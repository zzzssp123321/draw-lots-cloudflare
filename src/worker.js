import { DurableObject } from "cloudflare:workers";

const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_TEXT_LENGTH = 36;
const MAX_ENTRIES = 300;
const ACCESS_PASSWORD = "88888888";
const ACCESS_COOKIE = "draw_lots_access";
const ACCESS_COOKIE_VALUE = "ok";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "POST" && path === "/api/access") {
      const data = await readData(request);
      if (String(data.password || "") !== ACCESS_PASSWORD) {
        return jsonResponse({ ok: false, message: "密码不正确" }, 403);
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie": `${ACCESS_COOKIE}=${ACCESS_COOKIE_VALUE}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
        }
      });
    }

    if (!hasAccess(request)) {
      if (request.method === "GET" && acceptsHtml(request)) {
        return htmlResponse(lockPage(url.pathname + url.search));
      }
      return jsonResponse({ ok: false, message: "需要访问密码" }, 401);
    }

    if (request.method === "GET" && path === "/") {
      return htmlResponse(homePage());
    }

    if (request.method === "POST" && path === "/api/rooms") {
      const code = makeRoomCode();
      const token = cryptoRandom(18);
      const id = env.ROOMS.idFromName(code);
      const room = env.ROOMS.get(id);
      await room.fetch(new Request(`${url.origin}/room/init`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, token })
      }));
      return jsonResponse({
        ok: true,
        code,
        hostToken: token,
        hostUrl: `${url.origin}/h/${code}?token=${token}`,
        joinUrl: `${url.origin}/r/${code}`
      });
    }

    const hostMatch = path.match(/^\/h\/([A-Z0-9]{4,12})$/);
    if (request.method === "GET" && hostMatch) {
      return htmlResponse(appPage({ role: "host", roomCode: hostMatch[1], token: url.searchParams.get("token") || "" }));
    }

    const joinMatch = path.match(/^\/r\/([A-Z0-9]{4,12})$/);
    if (request.method === "GET" && joinMatch) {
      return htmlResponse(appPage({ role: "join", roomCode: joinMatch[1], token: "" }));
    }

    const wsMatch = path.match(/^\/ws\/([A-Z0-9]{4,12})$/);
    if (wsMatch) {
      const id = env.ROOMS.idFromName(wsMatch[1]);
      const room = env.ROOMS.get(id);
      return room.fetch(request);
    }

    const apiMatch = path.match(/^\/api\/rooms\/([A-Z0-9]{4,12})\/(state|add|shuffle|clear)$/);
    if (apiMatch) {
      const id = env.ROOMS.idFromName(apiMatch[1]);
      const room = env.ROOMS.get(id);
      return room.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  }
};

export class RoomObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.loaded = false;
    this.room = null;
  }

  async fetch(request) {
    await this.ensureLoaded();
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname.endsWith("/room/init")) {
      const data = await request.json();
      if (!this.room.code) {
        this.room.code = data.code;
        this.room.hostToken = data.token;
        await this.save();
      }
      return jsonResponse({ ok: true });
    }

    if (url.pathname.startsWith("/ws/")) {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const role = url.searchParams.get("role") === "host" ? "host" : "join";
      const token = url.searchParams.get("token") || "";
      const name = sanitizeText(url.searchParams.get("name") || "");
      if (role === "host" && token !== this.room.hostToken) {
        return new Response("Bad host token", { status: 403 });
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.serializeAttachment({ role, name, joinedAt: Date.now() });
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "hello", role, state: this.publicState(role === "host") }));
      this.broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === "GET" && url.pathname.endsWith("/state")) {
      const isHost = url.searchParams.get("token") === this.room.hostToken;
      return jsonResponse(this.publicState(isHost));
    }

    if (request.method === "POST" && url.pathname.endsWith("/add")) {
      const data = await readData(request);
      await this.addEntry(data.text || "", data.name || "");
      return jsonResponse({ ok: true, state: this.publicState(false) });
    }

    if (request.method === "POST" && url.pathname.endsWith("/shuffle")) {
      if (!this.isHostRequest(request, url)) return new Response("Forbidden", { status: 403 });
      await this.shuffleContents();
      return jsonResponse({ ok: true, state: this.publicState(true) });
    }

    if (request.method === "POST" && url.pathname.endsWith("/clear")) {
      if (!this.isHostRequest(request, url)) return new Response("Forbidden", { status: 403 });
      await this.clear();
      return jsonResponse({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws, message) {
    await this.ensureLoaded();
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    const meta = ws.deserializeAttachment() || {};
    const isHost = meta.role === "host";

    if (data.type === "submit") {
      await this.addEntry(data.text || "", data.name || meta.name || "");
    } else if (data.type === "start" && isHost) {
      await this.setPhase("ready", null);
    } else if (data.type === "shake" && isHost) {
      await this.shuffleContents();
      await this.setPhase("shaking", null, false);
      this.broadcast({ type: "shake", state: this.publicState(true) });
    } else if (data.type === "pour" && isHost) {
      await this.setPhase("pouring", null);
    } else if (data.type === "choose" && isHost) {
      const entry = this.room.entries.find((item) => item.id === data.id);
      if (entry) {
        await this.setPhase("chosen", entry.id);
      }
    } else if (data.type === "clear" && isHost) {
      await this.clear();
    } else if (data.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", now: Date.now() }));
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    ws.close(code, reason);
    this.broadcastPresence();
  }

  async ensureLoaded() {
    if (this.loaded) return;
    this.room = await this.ctx.storage.get("room");
    if (!this.room) {
      this.room = {
        code: "",
        hostToken: "",
        entries: [],
        phase: "idle",
        chosenId: null,
        version: 0,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
    }
    this.loaded = true;
  }

  async save() {
    this.room.updatedAt = Date.now();
    this.room.version++;
    await this.ctx.storage.put("room", this.room);
  }

  async addEntry(text, name) {
    text = sanitizeText(text);
    name = sanitizeText(name);
    if (!text) return;
    if (this.room.entries.length >= MAX_ENTRIES) {
      this.room.entries.shift();
    }
    this.room.entries.push({
      id: cryptoRandom(10),
      text,
      name,
      createdAt: Date.now()
    });
    this.room.phase = "idle";
    this.room.chosenId = null;
    await this.save();
    this.broadcast({ type: "entry-added", state: this.publicState(true) });
  }

  async shuffleContents() {
    const entries = this.room.entries;
    if (entries.length > 1) {
      const swaps = Math.max(1, entries.length);
      for (let index = 0; index < swaps; index++) {
        const a = Math.floor(Math.random() * entries.length);
        let b = Math.floor(Math.random() * entries.length);
        if (a === b) b = (b + 1) % entries.length;
        const text = entries[a].text;
        const name = entries[a].name;
        entries[a].text = entries[b].text;
        entries[a].name = entries[b].name;
        entries[b].text = text;
        entries[b].name = name;
      }
      await this.save();
      this.broadcast({ type: "shuffled", state: this.publicState(true) });
    }
  }

  async setPhase(phase, chosenId, shouldBroadcast = true) {
    this.room.phase = phase;
    this.room.chosenId = chosenId;
    await this.save();
    if (shouldBroadcast) {
      this.broadcast({ type: "phase", state: this.publicState(true) });
    }
  }

  async clear() {
    this.room.entries = [];
    this.room.phase = "idle";
    this.room.chosenId = null;
    await this.save();
    this.broadcast({ type: "cleared", state: this.publicState(true) });
  }

  publicState(includeText) {
    const chosen = this.room.entries.find((item) => item.id === this.room.chosenId);
    return {
      code: this.room.code,
      count: this.room.entries.length,
      phase: this.room.phase,
      chosenId: this.room.chosenId,
      chosenText: chosen ? chosen.text : "",
      chosenName: chosen ? chosen.name : "",
      version: this.room.version,
      viewers: this.ctx.getWebSockets().length,
      entries: this.room.entries.map((item) => ({
        id: item.id,
        text: includeText || this.room.chosenId === item.id ? item.text : "",
        name: includeText ? item.name : "",
        createdAt: item.createdAt
      }))
    };
  }

  broadcast(payload) {
    const text = JSON.stringify(payload);
    for (const socket of this.ctx.getWebSockets()) {
      try {
        const meta = socket.deserializeAttachment() || {};
        if (payload.state && meta.role !== "host") {
          const guestPayload = { ...payload, state: this.publicState(false) };
          socket.send(JSON.stringify(guestPayload));
        } else {
          socket.send(text);
        }
      } catch {
        try { socket.close(1011, "send failed"); } catch {}
      }
    }
  }

  broadcastPresence() {
    this.broadcast({ type: "presence", state: this.publicState(true) });
  }

  isHostRequest(request, url) {
    return url.searchParams.get("token") === this.room.hostToken || request.headers.get("x-host-token") === this.room.hostToken;
  }
}

async function readData(request) {
  const contentType = request.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return request.json();
  }
  const form = await request.formData();
  return Object.fromEntries(form.entries());
}

function makeRoomCode() {
  let code = "";
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  for (const byte of bytes) {
    code += ROOM_CODE_CHARS[byte % ROOM_CODE_CHARS.length];
  }
  return code;
}

function cryptoRandom(length) {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}

function sanitizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_LENGTH);
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

function htmlResponse(body) {
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

function hasAccess(request) {
  const cookie = request.headers.get("cookie") || "";
  return cookie.split(";").some((part) => {
    const [name, value] = part.trim().split("=");
    return name === ACCESS_COOKIE && value === ACCESS_COOKIE_VALUE;
  });
}

function acceptsHtml(request) {
  const accept = request.headers.get("accept") || "";
  return accept.includes("text/html") || accept.includes("*/*");
}

function lockPage(returnTo) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>输入访问密码</title>
  <style>${baseCss()}</style>
</head>
<body class="home">
  <main class="home-panel">
    <div class="brand-mark">锁</div>
    <h1>请输入访问密码</h1>
    <p>为了防止无关人员进入，访问联机抓阄页面前需要输入密码。</p>
    <form id="gate" class="gate-form">
      <input id="password" type="password" inputmode="numeric" autocomplete="current-password" placeholder="请输入密码">
      <button>进入</button>
    </form>
    <div id="message" class="gate-message"></div>
  </main>
  <script>
    const returnTo = ${JSON.stringify(returnTo || "/")};
    document.getElementById('gate').onsubmit = async (event) => {
      event.preventDefault();
      const password = document.getElementById('password').value;
      const message = document.getElementById('message');
      const res = await fetch('/api/access', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password })
      });
      if (res.ok) {
        location.href = returnTo;
      } else {
        message.textContent = '密码不正确';
      }
    };
    document.getElementById('password').focus();
  </script>
</body>
</html>`;
}

function homePage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>联机抓阄</title>
  <style>${baseCss()}</style>
</head>
<body class="home">
  <main class="home-panel">
    <div class="brand-mark">抓</div>
    <h1>联机抓阄</h1>
    <p>创建一个房间，把参与者链接发给大家。所有手机和电脑都能实时塞纸条，主持人负责摇瓶和选择。</p>
    <button id="create">创建房间</button>
    <div id="links" class="links"></div>
  </main>
  <script>
    document.getElementById('create').onclick = async () => {
      const button = document.getElementById('create');
      button.disabled = true;
      button.textContent = '创建中...';
      const room = await fetch('/api/rooms', { method: 'POST' }).then((r) => r.json());
      document.getElementById('links').innerHTML =
        '<b>房间码：' + room.code + '</b>' +
        '<label>主持人链接</label><input readonly value="' + room.hostUrl + '">' +
        '<label>参与者链接</label><input readonly value="' + room.joinUrl + '">' +
        '<a class="open" href="' + room.hostUrl + '">打开主持人页面</a>';
      button.textContent = '再创建一个房间';
      button.disabled = false;
    };
  </script>
</body>
</html>`;
}

function appPage({ role, roomCode, token }) {
  const isHost = role === "host";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${isHost ? "主持人" : "提交纸条"} - ${roomCode}</title>
  <style>${baseCss()}${appCss()}</style>
</head>
<body>
  <div class="app ${isHost ? "host-mode" : "join-mode"}">
    <aside class="side">
      <div>
        <div class="room-label">房间 ${roomCode}</div>
        <h1>${isHost ? "主持人抓阄" : "塞纸条"}</h1>
        <p class="hint">${isHost ? "把参与者链接发给大家。纸团会实时进入瓶子，摇瓶会打乱纸团和内容。" : "写下内容提交，纸团会实时进入主持人的瓶子。瓶内不会显示内容。"}</p>
      </div>
      ${isHost ? hostControls(roomCode) : joinControls()}
      <div id="status" class="status">连接中...</div>
    </aside>
    <main class="stage">
      <div id="caption" class="caption">连接中...</div>
      <canvas id="canvas"></canvas>
      <div class="mobile-controls">
        ${isHost ? '<button id="mStart">开始抓阄</button><div id="mResult"></div>' : '<a id="mJoinLink" href="#submit">提交纸条</a>'}
      </div>
    </main>
  </div>
  <div id="resultOverlay" class="result-overlay hidden">
    <div class="result-card">
      <div class="result-kicker">抽签结果</div>
      <div id="overlayText" class="result-text"></div>
      <div id="overlayMeta" class="result-meta"></div>
    </div>
  </div>
  <script>
    window.__ROOM__ = ${JSON.stringify({ role, roomCode, token })};
  </script>
  <script>${clientJs()}</script>
</body>
</html>`;
}

function hostControls(roomCode) {
  return `
    <div class="link-card">
      <label>参与者链接</label>
      <input id="joinUrl" readonly value="">
      <button id="copyJoin" class="secondary">复制参与者链接</button>
    </div>
    <div class="control-grid">
      <button id="start">开始抓阄</button>
      <button id="toggle" class="secondary">查看所有内容</button>
      <button id="clear" class="secondary">清空纸条</button>
    </div>
    <div class="list" id="list"></div>
    <div class="result" id="result">等待纸条</div>`;
}

function joinControls() {
  return `
    <form id="submitForm" class="submit-form">
      <label>你的名字，可不填</label>
      <input id="name" maxlength="18" placeholder="例如：小王">
      <label>纸条内容</label>
      <textarea id="text" maxlength="${MAX_TEXT_LENGTH}" placeholder="请输入 ${MAX_TEXT_LENGTH} 字以内的内容"></textarea>
      <button>塞进瓶子</button>
    </form>
    <div class="result" id="result">等待连接</div>`;
}

function baseCss() {
  return `
*{box-sizing:border-box}html,body{margin:0;min-height:100%;font-family:"Microsoft YaHei UI",system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#2e261c;background:#f3ead7}button,input,textarea{font:inherit}button{height:44px;border:0;border-radius:6px;background:#6f2e17;color:#fff;font-weight:800;cursor:pointer}button:disabled{opacity:.65;cursor:default}.secondary{background:#765d3e}.home{min-height:100vh;display:grid;place-items:center;padding:24px;background:#f8efd9}.home-panel{width:min(560px,100%);background:#fffaf0;border:1px solid #d8bf91;border-radius:8px;padding:28px;box-shadow:0 18px 44px rgba(80,50,20,.16)}.brand-mark{width:58px;height:58px;border-radius:8px;display:grid;place-items:center;background:#6f2e17;color:#fff;font-size:30px;font-weight:900}.home h1{font-size:34px;margin:18px 0 8px}.home p{color:#6e5a41;line-height:1.7}.home button{width:100%;margin-top:12px}.links{display:grid;gap:8px;margin-top:16px}.links label{font-weight:800;margin-top:8px}.links input,.gate-form input{width:100%;border:1px solid #c9ad78;border-radius:6px;padding:10px;background:#fffdf7}.gate-form{display:grid;gap:10px;margin-top:16px}.gate-message{min-height:24px;margin-top:12px;color:#6f2e17;font-weight:800}.open{display:block;text-align:center;text-decoration:none;color:#fff;background:#6f2e17;border-radius:6px;padding:12px;font-weight:800;margin-top:8px}`;
}

function appCss() {
  return `
.app{height:100vh;display:grid;grid-template-columns:330px 1fr}.side{background:#fffaf0;border-right:1px solid #d8bf91;padding:18px;display:flex;flex-direction:column;gap:12px;min-height:0}.room-label{font-weight:900;color:#6f2e17}.side h1{font-size:28px;margin:5px 0}.hint{color:#6e5a41;line-height:1.5;margin:0}.link-card{display:grid;gap:7px}.link-card label,.submit-form label{font-weight:800}.link-card input,.submit-form input,.submit-form textarea{width:100%;border:1px solid #c9ad78;border-radius:6px;background:#fffdf7;color:#2e261c;padding:10px}.control-grid{display:grid;grid-template-columns:1fr;gap:8px}.list{flex:1;min-height:120px;overflow:auto;border:1px solid #d8bf91;background:#fffdf7;border-radius:6px;padding:8px}.item{padding:7px;border-bottom:1px solid #eee0c6}.item:last-child{border-bottom:0}.result{min-height:54px;font-size:20px;font-weight:900;color:#6f2e17}.status{font-size:13px;color:#6e5a41}.stage{position:relative;min-width:0;background:#f8efd9}.caption{position:absolute;z-index:2;top:18px;left:0;right:0;text-align:center;font-size:21px;font-weight:900;color:#4d3b29}canvas{display:block;width:100%;height:100%}.submit-form{display:grid;gap:9px}.submit-form textarea{height:132px;resize:vertical}.mobile-controls{display:none}.result-overlay{position:fixed;inset:0;z-index:20;display:grid;place-items:center;padding:20px;background:rgba(58,42,26,.34);backdrop-filter:blur(3px)}.result-overlay.hidden{display:none}.result-card{width:min(560px,calc(100vw - 40px));background:#fffaf0;border:1px solid #d8bf91;border-radius:8px;padding:26px;text-align:center;box-shadow:0 24px 70px rgba(58,42,26,.28)}.result-kicker{font-size:15px;font-weight:900;color:#6f2e17;margin-bottom:10px}.result-text{font-size:clamp(28px,7vw,54px);line-height:1.18;font-weight:900;color:#2e261c;word-break:break-word}.result-meta{min-height:24px;margin-top:12px;color:#6e5a41;font-weight:800}@media(max-width:760px){.app{grid-template-columns:1fr}.join-mode{grid-template-columns:1fr}.host-mode .side{display:none}.join-mode .stage{display:none}.join-mode .side{border-right:0}.mobile-controls{display:block;position:absolute;left:12px;right:12px;bottom:12px;background:#fffaf0;border:1px solid #d8bf91;border-radius:8px;padding:10px;z-index:3}.mobile-controls button,.mobile-controls a{display:block;width:100%;text-align:center;text-decoration:none;color:#fff;background:#6f2e17;border-radius:6px;padding:12px;font-weight:800}}`;
}

function clientJs() {
  return `
const cfg=window.__ROOM__;
const isHost=cfg.role==='host';
const wsUrl=(location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws/'+cfg.roomCode+'?role='+cfg.role+(cfg.token?'&token='+encodeURIComponent(cfg.token):'');
const canvas=document.getElementById('canvas');
const ctx=canvas?canvas.getContext('2d'):null;
const caption=document.getElementById('caption');
const statusEl=document.getElementById('status');
const resultEl=document.getElementById('result');
const listEl=document.getElementById('list');
const resultOverlay=document.getElementById('resultOverlay');
const overlayText=document.getElementById('overlayText');
const overlayMeta=document.getElementById('overlayMeta');
let ws,state={entries:[],count:0,phase:'idle'},balls=[],show=false,started=false,shaking=false,pouring=false,choosing=false,winner=null,pourStart=0,shakeUntil=0,stopTimer=null,lastShakeSend=0;

function connect(){
  ws=new WebSocket(wsUrl);
  ws.onopen=()=>{statusEl.textContent='已实时连接';};
  ws.onclose=()=>{statusEl.textContent='连接断开，正在重连...';setTimeout(connect,900);};
  ws.onmessage=(event)=>handle(JSON.parse(event.data));
}
function send(data){if(ws&&ws.readyState===1)ws.send(JSON.stringify(data));}
function handle(msg){
  if(msg.state){state=msg.state;syncBalls();renderList();updateTexts();}
  if(msg.type==='entry-added')pulseNewBall();
  if(msg.type==='shake'||msg.type==='shuffled')randomizeTargets();
  if(msg.type==='phase'&&state.phase==='pouring')beginPour();
}
connect();

if(isHost){
  const joinUrl=location.origin+'/r/'+cfg.roomCode;
  document.getElementById('joinUrl').value=joinUrl;
  document.getElementById('copyJoin').onclick=async()=>{await navigator.clipboard.writeText(joinUrl);statusEl.textContent='参与者链接已复制';};
  document.getElementById('start').onclick=startDraw;
  const mStart=document.getElementById('mStart'); if(mStart)mStart.onclick=startDraw;
  document.getElementById('toggle').onclick=()=>{show=!show;document.getElementById('toggle').textContent=show?'隐藏所有内容':'查看所有内容';renderList();};
  document.getElementById('clear').onclick=()=>{send({type:'clear'});balls=[];winner=null;started=false;choosing=false;hideResultOverlay();};
} else {
  document.getElementById('submitForm').onsubmit=(event)=>{
    event.preventDefault();
  const text=document.getElementById('text').value.trim();
    const name=document.getElementById('name').value.trim();
    if(!text){resultEl.textContent='先写一点内容';return;}
    send({type:'submit',text,name});
    document.getElementById('text').value='';
    resultEl.textContent='已塞进瓶子';
    hideResultOverlay();
  };
}

function startDraw(){if(!balls.length){resultEl.textContent='还没有纸团';return;}started=true;choosing=false;pouring=false;winner=null;hideResultOverlay();caption.textContent='按住或拖动瓶身摇动';resultEl.textContent='请摇瓶';send({type:'start'});}
function resize(){if(!canvas)return;canvas.width=canvas.clientWidth*devicePixelRatio;canvas.height=canvas.clientHeight*devicePixelRatio;ctx.setTransform(devicePixelRatio,0,0,devicePixelRatio,0,0);}addEventListener('resize',resize);resize();
if(canvas){canvas.addEventListener('mousedown',down);canvas.addEventListener('mousemove',move);canvas.addEventListener('touchstart',touch,{passive:false});canvas.addEventListener('touchmove',touch,{passive:false});canvas.addEventListener('click',pick);}
function down(e){if(choosing){return;}shake(e.offsetX,e.offsetY);}
function move(e){if(e.buttons)shake(e.offsetX,e.offsetY);}
function touch(e){e.preventDefault();const r=canvas.getBoundingClientRect(),t=e.touches[0];shake(t.clientX-r.left,t.clientY-r.top);}
function inBottle(x,y){const cx=canvas.clientWidth/2,cy=canvas.clientHeight*.48;return Math.abs(x-cx)<170&&Math.abs(y-cy)<225;}
function shake(x,y){if(!isHost||!started||pouring||!inBottle(x,y))return;shaking=true;shakeUntil=performance.now()+450;caption.textContent='摇动中；停下 3 秒后倒出';clearTimeout(stopTimer);stopTimer=setTimeout(()=>{send({type:'pour'});beginPour();},3000);if(performance.now()-lastShakeSend>180){lastShakeSend=performance.now();send({type:'shake'});randomizeTargets();}}
function beginPour(){if(!isHost||pouring)return;started=false;shaking=false;pouring=true;choosing=false;pourStart=performance.now();balls.forEach((b,i)=>{b.fx=b.x;b.fy=b.y;b.tx=canvas.clientWidth*.58+(i-balls.length/2)*38+(Math.random()*70-35);b.ty=canvas.clientHeight-124+(Math.random()*78-48);b.a=Math.random()*56-28;});caption.textContent='纸团正在倒出来';}
function pick(e){if(!isHost||!choosing)return;let best=null,bd=9999;for(const b of balls){const d=Math.hypot(e.offsetX-b.x,e.offsetY-b.y);if(d<bd){bd=d;best=b;}}if(best&&bd<40){winner=best;choosing=false;send({type:'choose',id:best.id});resultEl.textContent='你选中：'+(best.text||'等待同步');caption.textContent='已选中';showResultOverlay(best.text||state.chosenText||'等待同步',state.chosenName||'');}}
function syncBalls(){for(const it of state.entries||[]){let b=balls.find(x=>x.id===it.id);if(!b){const p=randomBottlePoint();b={id:it.id,text:it.text||'',lx:p.x,ly:p.y,vlx:p.x,vly:p.y,x:0,y:0,size:14+Math.random()*5,rot:Math.random()*30-15};balls.push(b);}else if(it.text){b.text=it.text;}}balls=balls.filter(b=>(state.entries||[]).some(i=>i.id===b.id));if(state.chosenId){const found=balls.find(b=>b.id===state.chosenId);if(found)winner=found;}}
function randomBottlePoint(){for(let i=0;i<80;i++){const x=Math.random()*152-76,y=Math.random()*186-48,nx=x/76,ny=(y-44)/118;if(y>-52&&y<138&&nx*nx+ny*ny<=1)return{x,y};}return{x:Math.random()*96-48,y:Math.random()*102+10};}
function randomizeTargets(){balls.forEach(b=>{const p=randomBottlePoint();b.lx=p.x;b.ly=p.y;b.rot=Math.random()*70-35;});}
function pulseNewBall(){if(isHost){caption.textContent='新纸团已进入瓶子';setTimeout(updateTexts,900);}}
function renderList(){if(!listEl)return;listEl.innerHTML='';(state.entries||[]).forEach((it,i)=>{const d=document.createElement('div');d.className='item';d.textContent=show?(i+1)+'. '+(it.text||'')+(it.name?' / '+it.name:''):'纸团 '+(i+1);listEl.appendChild(d);});if(!(state.entries||[]).length)listEl.innerHTML='<div class="item">暂无纸团</div>';}
function showResultOverlay(text,name){if(!resultOverlay||!overlayText)return;overlayText.textContent=text||'';overlayMeta.textContent=name?'提交者：'+name:'';resultOverlay.classList.remove('hidden');}
function hideResultOverlay(){if(resultOverlay)resultOverlay.classList.add('hidden');}
function updateTexts(){if(!caption)return;if(state.phase==='chosen'&&state.chosenText){caption.textContent='已选中';resultEl.textContent='抽中：'+state.chosenText;showResultOverlay(state.chosenText,state.chosenName||'');}else{if(state.phase==='idle'||state.phase==='ready'||state.phase==='shaking'||state.phase==='pouring'){hideResultOverlay();} if(!started&&!pouring&&!choosing&&!winner){caption.textContent=balls.length?'瓶中共有 '+balls.length+' 个纸团':'等待纸条';if(isHost)resultEl.textContent=balls.length?'瓶中共有 '+balls.length+' 个纸团':'等待纸条';}}}
function bg(w,h){ctx.fillStyle='#f8efd9';ctx.fillRect(0,0,w,h);ctx.strokeStyle='#ead9b6';ctx.lineWidth=1;for(let i=0;i<18;i++){let x=i*w/17;ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x-160,h);ctx.stroke();}ctx.fillStyle='#dfcaa2';ctx.beginPath();ctx.ellipse(w*.5,h*.82,w*.27,h*.11,0,0,7);ctx.fill();ctx.fillStyle='#f2dfb9';ctx.beginPath();ctx.ellipse(w*.5,h*.825,w*.23,h*.075,0,0,7);ctx.fill();}
function bottle(cx,cy,rot,label){ctx.save();ctx.translate(cx,cy);ctx.rotate(rot*Math.PI/180);ctx.fillStyle='#cde8e3';ctx.strokeStyle='#32746d';ctx.lineWidth=4;path([[-54,-190],[54,-190],[52,-122],[88,-80],[112,114],[70,178],[-70,178],[-112,114],[-88,-80],[-52,-122]],true);ctx.fill();ctx.stroke();ctx.fillStyle='#e8faf6';ctx.strokeStyle='#74aaa2';ctx.lineWidth=2;path([[-36,-174],[36,-174],[34,-118],[66,-76],[84,92],[52,140],[-52,140],[-84,92],[-66,-76],[-34,-118]],true);ctx.fill();ctx.stroke();ctx.fillStyle='#8a4f2b';ctx.strokeStyle='#5a2e18';ctx.lineWidth=2;ctx.fillRect(-62,-210,124,26);ctx.strokeRect(-62,-210,124,26);ctx.strokeStyle='rgba(255,255,255,.85)';ctx.lineWidth=5;ctx.beginPath();ctx.moveTo(-36,-150);ctx.lineTo(-36,90);ctx.stroke();ctx.fillStyle='#27625c';ctx.font='700 18px Microsoft YaHei UI';ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(label,0,48);ctx.restore();}
function path(points,close){ctx.beginPath();ctx.moveTo(points[0][0],points[0][1]);for(let i=1;i<points.length;i++)ctx.lineTo(points[i][0],points[i][1]);if(close)ctx.closePath();}
function ball(b,selectable){const r=b.size+(selectable?4:0);ctx.save();ctx.translate(b.x,b.y);ctx.rotate(b.rot*Math.PI/180);ctx.fillStyle='#ffe169';ctx.strokeStyle=selectable?'#aa5616':'#be8f41';ctx.lineWidth=selectable?2.2:1.4;ctx.beginPath();ctx.ellipse(0,0,r,r*.86,0,0,7);ctx.fill();ctx.stroke();ctx.strokeStyle='#b49f6b';ctx.beginPath();ctx.moveTo(-r*.55,-r*.08);ctx.lineTo(r*.48,r*.34);ctx.moveTo(-r*.16,-r*.62);ctx.lineTo(r*.18,r*.62);ctx.stroke();ctx.strokeStyle='rgba(255,252,218,.9)';ctx.beginPath();ctx.moveTo(-r*.6,r*.34);ctx.lineTo(r*.42,-r*.44);ctx.stroke();ctx.restore();}
function opened(b){ctx.save();ctx.translate(b.x,b.y);ctx.fillStyle='#ffe169';ctx.strokeStyle='#b95d16';ctx.lineWidth=3;ctx.fillRect(-95,-32,190,64);ctx.strokeRect(-95,-32,190,64);ctx.strokeStyle='#b95d16';ctx.lineWidth=4;ctx.beginPath();ctx.ellipse(0,0,112,48,0,0,7);ctx.stroke();ctx.fillStyle='#3a2a1a';ctx.font='700 16px Microsoft YaHei UI';ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(b.text||state.chosenText||'',0,0,174);ctx.restore();}
function drawLoop(){if(!canvas)return;const w=canvas.clientWidth,h=canvas.clientHeight;bg(w,h);const now=performance.now(),cx=w/2,cy=h*.48;let phase=0;if(shaking&&now<shakeUntil)phase=Math.sin(now*.07)*(1-(shakeUntil-now)/450);else if(shaking){shaking=false;phase=0;}let pour=0;if(pouring){pour=Math.min(1,(now-pourStart)/2100);pour=1-Math.pow(1-pour,3);if(pour>=1){pouring=false;choosing=true;caption.textContent='点击一个纸团来选择';resultEl.textContent='请选择一个纸团';}}const tilt=pour*62,shakeX=phase*16,rot=tilt+phase*7;bottle(cx+shakeX,cy,rot,pouring||pour>0?'倒出中':shaking?'摇动中':started?'等待摇动':'纸团瓶');for(const b of balls){if(pour>0||choosing||winner){if(pour>0&&pour<1){const arc=Math.sin(pour*Math.PI)*80;b.x=b.fx+(b.tx-b.fx)*pour;b.y=b.fy+(b.ty-b.fy)*pour-arc;b.rot=b.a*pour+tilt*.15;} if(winner===b)opened(b);else ball(b,choosing);}else{b.vlx+=(b.lx-b.vlx)*.28;b.vly+=(b.ly-b.vly)*.28;b.x=cx+shakeX+b.vlx;b.y=cy+b.vly;ball(b,false);}}requestAnimationFrame(drawLoop);}drawLoop();
`;
}
