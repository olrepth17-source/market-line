/**
 * LINEで「取得」と送ると GitHub Actions を起動して最新の市況通知を送らせる Webhook。
 * Cloudflare Workers（無料プラン）で動かす。
 *
 * 環境変数（Workers の Settings → Variables and Secrets。すべて Secret として登録）:
 *   LINE_CHANNEL_SECRET        LINE Developers ［チャネル基本設定］のチャネルシークレット
 *   LINE_CHANNEL_ACCESS_TOKEN  ［Messaging API設定］の長期トークン（GitHub Secretsと同じ値）
 *   GITHUB_PAT                 GitHubのFine-grained PAT（対象リポジトリのActions: Read and write のみ）
 *   GITHUB_REPO                "ユーザー名/リポジトリ名" 形式
 *   WORKFLOW_FILE              "morning-notify.yml"
 *   GITHUB_BRANCH              "main"（省略可）
 *
 * トリガーになる言葉は TRIGGERS を書き換えれば変えられる。
 */

const TRIGGERS = ["取得", "更新", "test"];

async function verifySignature(secret, body, signature) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return expected === signature;
}

// 任意のリポジトリ/ワークフローを workflow_dispatch で起動する。
// 使う全リポジトリに対し GITHUB_PAT が Actions: Read and write を持っている必要がある。
async function dispatchRepo(repo, file, env) {
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${file}/dispatches`;
  const r = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GITHUB_PAT}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "line-ondemand-trigger",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: env.GITHUB_BRANCH || "main" }),
  });
  return r.status === 204 ? null : `${r.status} ${await r.text()}`;
}

// LINEの「取得」などオンデマンド起動は従来どおり market-line を叩く。
async function dispatchWorkflow(env) {
  return dispatchRepo(env.GITHUB_REPO, env.WORKFLOW_FILE, env);
}

// 定時実行の割り当て: cron(UTC, wrangler.toml / Cron Triggers と完全一致)→ 起動する [repo, ファイル] 群。
// これで market-line と morning-brief の両方を1つのWorkerから定時起動し、GitHubの schedule を廃止できる
// （schedule を持たないワークフローは60日無活動で自動停止しない）。
const CRON_JOBS = {
  "0 23 * * SUN-THU": [                                      // 08:00 JST
    ["olrepth17-source/market-line", "morning-notify.yml"],
    ["olrepth17-source/morning-brief", "morning-brief.yml"],
  ],
  "40 2 * * MON-FRI": [["olrepth17-source/market-line", "morning-notify.yml"]], // 11:40 JST
  "0 6 * * MON-FRI":  [["olrepth17-source/market-line", "morning-notify.yml"]], // 15:00 JST
  "0 7 * * MON-FRI":  [["olrepth17-source/morning-brief", "morning-brief.yml"]],// 16:00 JST
  "0 9 * * MON-FRI":  [["olrepth17-source/market-line", "morning-notify.yml"]], // 18:00 JST
};

async function reply(env, replyToken, text) {
  // Reply APIは無料枠の通数を消費しない
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ replyToken, messages: [{ type: "text", text }] }),
  });
}

export default {
  // 定時実行（wrangler.toml の [triggers] crons / もしくはダッシュボードの Cron Triggers）。
  // 混雑で遅延・停止する GitHub の schedule の代わり。発火した cron に割り当てた workflow を起動するだけ
  // （撮影・生成・LINE送信はActions側が従来どおり行う）。未知の cron なら安全側で market-line を起動。
  async scheduled(event, env, ctx) {
    const jobs = CRON_JOBS[event.cron] || [[env.GITHUB_REPO, env.WORKFLOW_FILE]];
    ctx.waitUntil(Promise.all(jobs.map(([repo, file]) => dispatchRepo(repo, file, env))));
  },

  async fetch(request, env) {
    // LINE Developersの「検証」ボタンはGET/POST両方来るので、署名不一致以外は200を返す
    if (request.method !== "POST") return new Response("ok");

    const body = await request.text();
    const signature = request.headers.get("x-line-signature") || "";
    if (!(await verifySignature(env.LINE_CHANNEL_SECRET, body, signature))) {
      return new Response("bad signature", { status: 403 });
    }

    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return new Response("ok");
    }

    for (const ev of payload.events ?? []) {
      if (ev.type !== "message" || ev.message?.type !== "text") continue;
      if (!TRIGGERS.includes(ev.message.text.trim())) continue;

      const err = await dispatchWorkflow(env);
      await reply(
        env,
        ev.replyToken,
        err === null
          ? "取得を開始しました。2〜4分ほどで届きます"
          : `GitHub Actionsの起動に失敗しました（${err.slice(0, 120)}）`,
      );
    }
    return new Response("ok");
  },
};
