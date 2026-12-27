import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { computeActorKey, decryptContact, LocalD1Ledger } from "@soirepo/intake";
import {
  CallbackTokenManager,
  escapeTelegramMarkdownV2,
  FakeTelegramTransport
} from "@soirepo/notifications";
import {
  createGatewayFetchHandler,
  extractUrlAndFocus,
  parseTelegramMessage,
  SoiRepoGateway,
  type TargetResolver
} from "../../apps/gateway/src/index.js";

describe("Phase 02 Telegram webhook, Privacy/Guest Mode, callbacks & internal APIs (T10, T13)", () => {
  const secret = "tg_webhook_secret_test";
  const ghSecret = "gh_webhook_secret_test";

  function createHarness(withResolver = true) {
    const ledger = new LocalD1Ledger(":memory:");
    const telegram = new FakeTelegramTransport();
    const resolver = withResolver
      ? async (parsed: { repository: string; pathHint: string | null }) => ({
          repository_id: "123456",
          repository: parsed.repository,
          visibility: "public" as const,
          commit_sha: "b".repeat(40),
          scope_path: parsed.pathHint ?? ".",
          license_spdx: "MIT",
          snapshot_hash: "c".repeat(64)
        })
      : undefined;
    const gateway = new SoiRepoGateway(
      {
        bot_id: "bot_test",
        webhook_secret: secret,
        hmac_secret: "hmac_secret_test",
        contact_encryption_key: "contact_enc_key_test_distinct",
        github_webhook_secret: ghSecret,
        public_base_url: "https://soirepo.example"
      },
      ledger,
      telegram,
      resolver
    );
    return { ledger, telegram, gateway };
  }

  it("rejects missing/wrong Telegram secret token and blocks bots/channels/forwards", async () => {
    const { ledger, gateway } = createHarness();
    try {
      const unauth = await gateway.handleTelegramWebhook({
        secretHeader: "wrong",
        rawBody: JSON.stringify({ update_id: 1 })
      });
      expect(unauth.http_status).toBe(401);

      const botMsg = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 2,
          message: {
            message_id: 1,
            from: { id: 99, is_bot: true },
            chat: { id: 99, type: "private" },
            text: "https://github.com/acme/demo"
          }
        })
      });
      expect(botMsg.action).toBe("blocked_non_individual_sender");

      const fwd = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 3,
          message: {
            message_id: 2,
            from: { id: 101 },
            chat: { id: 101, type: "private" },
            forward_origin: { type: "user" },
            text: "https://github.com/acme/demo"
          }
        })
      });
      expect(fwd.action).toBe("rejected_forward");
    } finally {
      ledger.close();
    }
  });

  it("T10: enforces DM consent before admission, single guest answer, status token headers, and actor-bound single-use callbacks", async () => {
    const { ledger, telegram, gateway } = createHarness();
    try {
      // Guest without consent gets single answer with DM deep link
      const guest1 = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 10,
          guest_message: { guest_query_id: "gq_1", from_id: 777, text: "https://github.com/acme/demo" }
        })
      });
      expect(guest1.action).toBe("guest_consent_required");
      expect(telegram.sent.filter((m) => m.guest_query_id === "gq_1")).toHaveLength(1);

      // Submitting URL before /consent is blocked
      const noConsent = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 11,
          message: {
            message_id: 11,
            from: { id: 777 },
            chat: { id: 777, type: "private" },
            text: "kiểm tra quyền mạng https://github.com/acme/demo/tree/main/skills/net"
          }
        })
      });
      expect(noConsent.action).toBe("consent_required");

      // Grant consent in DM
      const consent = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 12,
          message: {
            message_id: 12,
            from: { id: 777 },
            chat: { id: 777, type: "private" },
            text: "/consent"
          }
        })
      });
      expect(consent.action).toBe("consent_granted");

      // Local focus parser extracts network focus without LLM
      expect(extractUrlAndFocus("kiểm tra quyền mạng https://github.com/acme/demo").focus).toBe("network");

      // Now submission reserves work and returns status token link
      const admitted = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 13,
          message: {
            message_id: 13,
            from: { id: 777 },
            chat: { id: 777, type: "private" },
            text: "kiểm tra quyền mạng https://github.com/acme/demo/tree/main/skills/net"
          }
        })
      });
      expect(admitted.admission?.outcome).toBe("reserved");

      // Status token has no-store & noindex and never leaks actor/prompt
      const tok = gateway.issueStatusToken(admitted.admission!.work_id!, "queued");
      const st = gateway.getStatus(tok);
      expect(st.http_status).toBe(200);
      expect(st.headers["Cache-Control"]).toBe("no-store");
      expect(st.headers["X-Robots-Tag"]).toContain("noindex");
      expect(JSON.stringify(st.body)).not.toContain("777");

      // Callback token bound to actor + single use
      const cbMgr = new CallbackTokenManager("cb_secret");
      const cbToken = cbMgr.issue({ actor_key: "actor_A", action: "select_skill", target_ref: "skills/a" });
      expect(cbMgr.verifyAndConsume(cbToken, "actor_B", "select_skill").ok).toBe(false);
      expect(cbMgr.verifyAndConsume(cbToken, "actor_A", "select_skill").ok).toBe(true);
      expect(cbMgr.verifyAndConsume(cbToken, "actor_A", "select_skill").ok).toBe(false);

      // GitHub webhook HMAC verification
      const body = JSON.stringify({ action: "completed" });
      const goodSig = "sha256=" + crypto.createHmac("sha256", ghSecret).update(body).digest("hex");
      expect(gateway.verifyGitHubWebhook(body, goodSig).valid).toBe(true);
      expect(gateway.verifyGitHubWebhook(body, "sha256=deadbeef").http_status).toBe(401);
    } finally {
      ledger.close();
    }
  });

  it("02.1b–02.1f & 02.4e: supports all bot commands, entities, encrypted contacts/topics, callbacks, MarkdownV2, editMessageText, and 429 retry_after", async () => {
    const ledger = new LocalD1Ledger(":memory:");
    const telegram = new FakeTelegramTransport();
    const secret = "tg_secret_2";
    const hmacSecret = "hmac_secret_2";
    const contactKey = "contact_key_2";
    const resolver: TargetResolver = async (parsed) => ({
      repository_id: "9901",
      repository: parsed.repository,
      visibility: "public",
      commit_sha: "c".repeat(40),
      scope_path: parsed.pathHint ?? ".",
      license_spdx: "Apache-2.0",
      snapshot_hash: "d".repeat(64)
    });
    const gateway = new SoiRepoGateway(
      {
        bot_id: "bot_2",
        bot_username: "SoiRepoBot",
        webhook_secret: secret,
        hmac_secret: hmacSecret,
        contact_encryption_key: contactKey,
        github_webhook_secret: "gh_sec_2",
        public_base_url: "https://soirepo.dev",
        watch_enabled: true,
        video_enabled: true
      },
      ledger,
      telegram,
      resolver
    );

    try {
      const parsed = parseTelegramMessage({
        text: "/scan@SoiRepoBot kiểm tra quyền mạng https://github.com/acme/net-skill",
        entities: [{ type: "url", offset: 37, length: 34 }]
      });
      expect(parsed.command).toBe("scan");
      expect(parsed.focus).toBe("network");
      expect(parsed.url).toBe("https://github.com/acme/net-skill");

      await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 201,
          message: { message_id: 1, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/consent" }
        })
      });

      const quotaGroup = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 202,
          message: { message_id: 2, from: { id: 888 }, chat: { id: -1001, type: "supergroup" }, text: "/quota" }
        })
      });
      expect(quotaGroup.action).toBe("quota_dm_only");

      const quotaDm = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 203,
          message: { message_id: 3, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/quota" }
        })
      });
      expect(quotaDm.action).toBe("quota_reported");

      telegram.simulateRateLimitOnce = true;
      const scanRes = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 204,
          message: {
            message_id: 4,
            from: { id: 888 },
            chat: { id: -1001, type: "supergroup" },
            message_thread_id: 42,
            text: "@SoiRepoBot https://github.com/acme/net-skill"
          }
        })
      });
      expect(scanRes.admission?.outcome).toBe("reserved");

      const contactRow = ledger.db
        .prepare("SELECT ciphertext FROM contacts WHERE channel = 'telegram' LIMIT 1")
        .get() as { ciphertext: string };
      const decrypted = JSON.parse(decryptContact(contactRow.ciphertext, contactKey));
      expect(decrypted.chat_id).toBe(-1001);
      expect(decrypted.message_thread_id).toBe(42);

      const statusRes = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 205,
          message: { message_id: 5, from: { id: 888 }, chat: { id: 888, type: "private" }, text: `/status ${scanRes.admission!.work_id}` }
        })
      });
      expect(statusRes.action).toBe("status_reported");

      const licRes = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 206,
          message: { message_id: 6, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/license acme/net-skill" }
        })
      });
      expect(licRes.action).toBe("license_cache_hit");

      const cmpRes = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 207,
          message: { message_id: 7, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/compare r_1 r_2" }
        })
      });
      expect(cmpRes.action).toBe("compare_checked");

      const groupAppeal = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 208,
          message: { message_id: 8, from: { id: 888 }, chat: { id: -1001, type: "supergroup" }, text: "/appeal r_1 false positive" }
        })
      });
      expect(groupAppeal.action).toBe("ticket_dm_required");

      const dmAppeal = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 209,
          message: { message_id: 9, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/appeal r_1 false positive" }
        })
      });
      expect(dmAppeal.action).toMatch(/^ticket_created:tkt_/);

      const wOn = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 210,
          message: { message_id: 10, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/watch sc_demo acme/net-skill" }
        })
      });
      expect(wOn.action).toBe("watch_enabled");

      const wList = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 211,
          message: { message_id: 11, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/watches" }
        })
      });
      expect(wList.action).toBe("watches_listed");

      const actorKey = computeActorKey("888", hmacSecret);
      const cancelTok = gateway.getCallbackManager().issue({
        actor_key: actorKey,
        action: "cancel",
        target_ref: scanRes.admission!.work_id!
      });
      const cbCancel = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 212,
          callback_query: { id: "cb_1", from: { id: 888 }, data: `cancel:${cancelTok}` }
        })
      });
      expect(cbCancel.action).toBe("callback_cancel_processed");

      const revRes = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 213,
          message: { message_id: 13, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/revoke" }
        })
      });
      expect(revRes.action).toBe("consent_revoked");
      expect(ledger.hasActiveConsent("public", actorKey, "review")).toBe(false);

      const delPrompt = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 214,
          message: { message_id: 14, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/delete" }
        })
      });
      expect(delPrompt.action).toBe("delete_confirmation_requested");

      const delConfirm = await gateway.handleTelegramWebhook({
        secretHeader: secret,
        rawBody: JSON.stringify({
          update_id: 215,
          message: { message_id: 15, from: { id: 888 }, chat: { id: 888, type: "private" }, text: "/delete confirm" }
        })
      });
      expect(delConfirm.action).toBe("actor_deleted");
      const activeWatches = ledger.db
        .prepare("SELECT COUNT(*) AS c FROM watches WHERE actor_key = ? AND state = 'active'")
        .get(actorKey) as { c: number };
      expect(activeWatches.c).toBe(0);

      expect(escapeTelegramMarkdownV2("a_b*c[d](e).!")).toContain("\\_");
      telegram.simulateEditFailureOnce = true;
      const edited = await telegram.editMessageText("888", "101", "Updated report link");
      expect(edited.status).toBe("sent");

      const httpHandler = createGatewayFetchHandler({
        gateway,
        ledger,
        auth: {
          intakeToken: "int_tok",
          workerTokens: { wrk_tok: { worker_id: "worker-1", allowed_pools: ["review"] } }
        }
      });
      const forbiddenPool = await httpHandler.handle({
        method: "POST",
        pathname: "/internal/v1/leases",
        headers: { authorization: "Bearer wrk_tok" },
        bodyText: JSON.stringify({ pool: "publish" })
      });
      expect(forbiddenPool.status).toBe(403);
      const noWork = await httpHandler.handle({
        method: "POST",
        pathname: "/internal/v1/leases",
        headers: { authorization: "Bearer wrk_tok" },
        bodyText: JSON.stringify({ pool: "review" })
      });
      expect(noWork.status).toBe(204);
    } finally {
      ledger.close();
    }
  });
});
