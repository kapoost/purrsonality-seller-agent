import { createAdcpServerFromPlatform, serve, verifyApiKey } from '@adcp/sdk/server';
import { verifyRequestSignature } from '@adcp/sdk/signing/server';
import { startAdminServer } from './admin/server.ts';
import { complyTest } from './comply.ts';
import { legacyCreativeFormatConverter } from './creative-formats.ts';
import { runMigrations } from './db/migrations.ts';
import { loadEnv } from './env.ts';
import { log } from './observability/logger.ts';
import { startHeartbeat } from './observability/heartbeat.ts';
import { startMetricsFlusher } from './observability/metrics-store.ts';
import { platform } from './platform.ts';
import { jwksResolver, replayStore, requestSigningCapability, revocationStore } from './signing.ts';
import { mockUpstream } from './upstream/mock.ts';
// `./signing.ts` holds the RFC 9421 verifier substrate: the JWKS resolver
// (carrying the conformance runner's registered keyids), the replay cache,
// the revocation list, and the advertised policy. Consumed here by the
// preTransport verifier, by well-known/proxy.ts (JWKS publication) and by
// well-known/adcp-capabilities.ts (discovery mirror).
import { seedDemoCreative } from './seed/demo-creative.ts';
import { idempotencyStore, mediaBuyStore, stateStore, taskRegistry, taskStore, wipePersistentTestState } from './stores/index.ts';
import { buildAdcpCapabilities, buildOAuthProtectedResource } from './well-known/adcp-capabilities.ts';
import { buildAgentCard } from './well-known/agent-card.ts';
import { startWellKnownProxy } from './well-known/proxy.ts';

const env = loadEnv();
await runMigrations();
// Drain accumulated comply-eval state from prior runs (creative status
// overrides surviving in `creatives`, deterministic task ids in
// `adcp_decisioning_tasks`, lingering `impressions`/`metrics_events`). Each
// Persistent stores (creatives, impressions, tasks) normally survive every
// process restart — that's how the demo keeps its Operator queue and live
// slot state between deploys. Explicitly opt in to `WIPE_ON_BOOT=1` when
// you need the AAO comply runner's dependency_impairment chain to see a
// blank slate; leaving the flag unset preserves state, which is the
// production expectation.
if (process.env['WIPE_ON_BOOT'] === '1') {
  const wipe = await wipePersistentTestState();
  if (wipe.tables_cleared.length > 0) {
    console.log('[startup] wiped persistent comply tables (WIPE_ON_BOOT=1):', wipe.tables_cleared.join(', '));
  }
}
// Rehydrate mockUpstream.orders from the Postgres shadow so media buys
// created before a redeploy remain visible to get_media_buys /
// update_media_buy / live-slot attribution. Runs after WIPE_ON_BOOT so
// an intentional wipe still hits a clean slate.
try {
  const restored = await mockUpstream.hydrateOrdersFromPostgres();
  if (restored > 0) console.log(`[startup] hydrated ${restored} orders from mock_orders`);
} catch (err) {
  console.log('[startup] mock_orders hydrate failed:', err instanceof Error ? err.message : String(err));
}
const seed = await seedDemoCreative();
if (seed.seeded) {
  console.log(`[startup] seeded ${seed.count} persona demo creatives for /live/result-slot`);
}
startMetricsFlusher();
startHeartbeat();
startAdminServer({
  port: env.ADMIN_PORT ?? env.PORT + 1,
  authToken: env.ADCP_AUTH_TOKEN,
  agentName: 'purrsonality-seller',
  agentVersion: '0.0.1',
  databaseBackend: env.DATABASE_URL ? 'postgres' : 'in-memory',
  nodeEnv: env.NODE_ENV,
});

// The SDK's `serve()` is a self-contained http.Server that only answers
// /mcp and /.well-known/oauth-protected-resource/mcp. To advertise an A2A
// Agent Card on the same origin we run the SDK on an internal port and
// front it with a Bun.serve proxy on env.PORT (see src/well-known/proxy.ts).
const sdkPort = env.PORT + 100;

serve(
  ({ taskStore }) =>
    createAdcpServerFromPlatform(platform, {
      name: 'purrsonality-seller',
      version: '0.0.1',
      // adcpVersion: '3.1-rc' — second pin attempt after Phase J commits made
      // 3.1-rc the active diagnostic target. Earlier attempt to pin '3.1'
      // (commit 3c0ab5d → revert ad410dd) regressed deterministic_creative on
      // the 3.0 grader because pinning forces SDK to emit 3.1 envelope
      // conventions even when 3.0 grader is the caller. Pin '3.1-rc' matches
      // the actual served release and may sidestep the 3.0-vs-3.1 envelope
      // split while satisfying version_negotiation's envelope_field_present
      // adcp_version check. If 3.0 grader regresses, revert.
      adcpVersion: '3.1',
      taskStore,
      taskRegistry,
      stateStore,
      idempotency: idempotencyStore,
      mediaBuyStore,
      resolveIdempotencyPrincipal: (ctx) => {
        const ctxAny = ctx as {
          authInfo?: { clientId?: string };
          account?: { id?: string };
        };
        return ctxAny.authInfo?.clientId ?? ctxAny.account?.id ?? 'anonymous';
      },
      // version_negotiation/get_capabilities_with_version requires the seller
      // to echo `adcp_version` on the envelope. SDK 9.x's regular dispatch
      // path already injects it via injectVersionIntoResponse, but the
      // auto-registered `get_adcp_capabilities` handler bypasses that wrapper
      // and returns capabilitiesResponse(data) directly through
      // applyResponseEnhancer. Wire it here so the discovery surface also
      // echoes the served release (advisory at 3.1, blocking at 3.2).
      responseEnhancer: (response) => {
        const sc = (response as { structuredContent?: Record<string, unknown> }).structuredContent;
        if (sc && typeof sc === 'object' && !('adcp_version' in sc)) {
          sc.adcp_version = '3.1';
        }
        const content = (response as { content?: Array<{ type: string; text?: string }> }).content;
        if (Array.isArray(content)) {
          const first = content[0];
          if (first?.type === 'text' && typeof first.text === 'string') {
            try {
              const parsed = JSON.parse(first.text) as Record<string, unknown>;
              if (parsed && typeof parsed === 'object' && !('adcp_version' in parsed)) {
                parsed.adcp_version = '3.1';
                first.text = JSON.stringify(parsed);
              }
            } catch {
              // Text isn't JSON — leave it alone.
            }
          }
        }
      },
      // RFC 9421 verification lives in `preTransport` on the serve() options
      // below, not in a `signedRequests:` block here — see the note there for
      // why the guard makes that config unreachable on the platform path.
      complyTest,
      // Projects stored legacy creative refs to canonical declarations on the
      // 3.1 wire. Without it an unmappable ref fails the entire list_creatives /
      // sync_creatives response — see creative-formats.ts for the store census.
      legacyCreativeFormatConverter,
    }),
  {
    port: sdkPort,
    // Override SDK's default InMemoryTaskStore with our Postgres-backed store
    // (see stores/index.ts). Without this, MCP Task lifecycle (comply_test_controller
    // `force_creative_status` → task_id → tasks_get poll) dies whenever Fly's
    // auto_stop_machines=suspend bounces the machine mid-poll — AAO surfaces
    // that as `deterministic_creative/Force creative to approved: Task failed`.
    taskStore,
    // Start the public proxy ONLY after the SDK is ready to receive forwarded
    // requests. Without this, proxy boots first and any request that arrives
    // during the ~50–200ms gap before SDK listen() returns gets a 502 from the
    // proxy's fetch(). CI storyboard runner hits security_baseline probes
    // immediately on connect, so the race was reliably reproducible there
    // even though local smoke (with a manual readiness wait) never saw it.
    onListening: () => {
      const agentUrl = `${env.PUBLIC_BASE_URL}/mcp`;
      startWellKnownProxy({
        publicPort: env.PORT,
        sdkPort,
        reviewAuthToken: env.ADCP_AUTH_TOKEN,
        agentCard: buildAgentCard({ agentUrl, version: '0.0.1' }),
        adcpCapabilities: buildAdcpCapabilities({
          agentUrl,
          agentName: 'purrsonality-seller',
        }),
        oauthProtectedResource: buildOAuthProtectedResource({
          resource: agentUrl,
        }),
      });
    },
    // RFC 9421 verification. `preTransport` runs after authentication and
    // before MCP dispatch, with the body already buffered into `req.rawBody`
    // so we can hash it without racing the transport's own read.
    //
    // Wired by hand rather than through `signedRequests:` because that config
    // is guarded on `capConfig.request_signing.supported === true`
    // (create-adcp-server.js:1403), and the platform path only populates that
    // top-level field from the deprecated "signed-requests" specialism — our
    // policy goes through `capabilities.overrides`, which the guard doesn't
    // read. Same SDK verifier either way.
    //
    // `required_for: []` (from requestSigningCapability) is load-bearing: an
    // unsigned request resolves to `{status: 'unsigned'}` and falls through
    // untouched, so the comply runner and our e2e specs keep working. Only a
    // request that actually carries a Signature header can be rejected here.
    // Note the SDK's own default for `required_for` is EVERY mutating task —
    // inheriting it would have 401'd the whole media-buy track.
    async preTransport(req, res) {
      const rawBody = req.rawBody ?? '';
      // The operation name decides `required_for` enforcement. MCP puts it in
      // params.name; a malformed or non-JSON body just leaves it undefined,
      // which the verifier reads as "not in any required_for list".
      let operation: string | undefined;
      try {
        const msg = JSON.parse(rawBody) as { method?: string; params?: { name?: string } };
        if (msg?.method === 'tools/call' && typeof msg.params?.name === 'string') {
          operation = msg.params.name;
        }
      } catch {
        // Not JSON — leave operation undefined.
      }
      // Build the absolute URL from PUBLIC_BASE_URL, NOT from the Host header:
      // the well-known proxy forwards to 127.0.0.1 and deletes `host`, so the
      // SDK server sees the loopback authority. @target-uri and @authority are
      // covered components, so signing against the public origin and verifying
      // against the internal one would fail every legitimate signature.
      // x-forwarded-host is set by our own proxy from the client's Host and
      // is overwritten there, so a caller cannot pick their own authority.
      // PUBLIC_BASE_URL is the .fly.dev name and only a last resort — signing
      // against the custom domain and verifying against it rejected every
      // legitimate signature with request_signature_invalid.
      const fwdHost = req.headers['x-forwarded-host'];
      const host = Array.isArray(fwdHost) ? fwdHost[0] : fwdHost;
      const fwdProto = req.headers['x-forwarded-proto'];
      const proto = (Array.isArray(fwdProto) ? fwdProto[0] : fwdProto) ?? 'https';
      const origin = host ? `${proto}://${host}` : env.PUBLIC_BASE_URL;
      const targetUrl = `${origin}${req.url ?? '/mcp'}`;
      try {
        await verifyRequestSignature(
          {
            method: req.method ?? 'POST',
            url: targetUrl,
            headers: req.headers,
            body: rawBody,
          },
          {
            capability: requestSigningCapability,
            jwks: jwksResolver,
            replayStore,
            revocationStore,
            ...(operation !== undefined && { operation }),
          },
        );
        return false;
      } catch (err) {
        const code = (err as { code?: string }).code;
        // Anything without a stable AdCP error code is a bug on our side, not
        // a bad signature — let it surface as a 500 rather than masquerading
        // as a verification failure.
        if (!code) throw err;
        log.warn('request_signature_rejected', { code, ...(operation && { operation }) });
        // The conformance grader reads the code from this header and matches
        // it byte-for-byte.
        res.writeHead(401, {
          'WWW-Authenticate': `Signature error="${code}"`,
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify({ error: code }));
        return true;
      }
    },
    authenticate: verifyApiKey({
      keys: {
        [env.ADCP_AUTH_TOKEN]: { principal: 'purrsonality-dev' },
        ...(env.ADCP_TEST_TOKEN && {
          [env.ADCP_TEST_TOKEN]: { principal: 'purrsonality-test' },
        }),
        ...(env.ADCP_ADDIE_TOKEN && {
          [env.ADCP_ADDIE_TOKEN]: { principal: 'purrsonality-addie-test' },
        }),
      },
      // AdCP test-kit convention (per `compliance/cache/<v>/test-kits/<kit>.yaml`):
      // sellers SHOULD accept any Bearer matching the kit's `demo-<kit>-v<N>`
      // prefix so the version suffix can rotate without breaking conformance
      // runs. security_baseline/assert_mechanism sends a random-invalid Bearer
      // alongside the valid one — accepting a permissive prefix would falsely
      // pass that probe, so the regex is anchored to the canonical version
      // suffix (`v<digits>` or `live-v<digits>`).
      verify: (token) => {
        if (/^demo-acme-outdoor-live-v\d+$/.test(token)) {
          return { principal: 'compliance-runner-live' };
        }
        if (/^demo-acme-outdoor-v\d+$/.test(token)) {
          return { principal: 'compliance-runner' };
        }
        // billing-gate-runner test kit: this bearer family is the spoofable
        // test principal for `commercial_relationship: passthrough_only` per
        // training-agent/commercial-relationships.ts. sync_accounts MUST
        // reject `billing: agent` with BILLING_NOT_PERMITTED_FOR_AGENT for
        // this principal — see handlers/accounts.ts upsert.
        if (/^demo-billing-passthrough-v\d+$/.test(token)) {
          return { principal: 'compliance-runner-passthrough' };
        }
        return null;
      },
    }),
  },
);

log.info('startup', {
  agent: 'purrsonality-seller',
  version: '0.0.1',
  listening_on: `${env.PUBLIC_BASE_URL}/mcp`,
  agent_card: `${env.PUBLIC_BASE_URL}/.well-known/agent.json`,
  specialisms: ['sales-non-guaranteed'],
  database: env.DATABASE_URL ? 'postgres' : 'in-memory',
  node_env: env.NODE_ENV,
});
