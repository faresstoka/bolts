import type { Config } from "@netlify/functions"
import { getStore } from "@netlify/blobs"
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto"

// BOLTS game server: public rooms, friends' online status, cloud saves.
//   GET    /api/rooms               -> { rooms: [...] }  (rooms seen in the last minute)
//   POST   /api/rooms               { code, host, mode, players, max }
//   DELETE /api/rooms?code=XXXXX
//   GET    /api/presence?codes=A,B  -> { friends: { A: {name, level, room, online} | null } }
//   POST   /api/presence            { code, name, room, level }
//   GET    /api/save/:id            -> { save }
//   PUT    /api/save/:id            body: the save object

const ROOM_TTL = 60_000 // hosts re-list every 20 s
const ONLINE_TTL = 100_000 // players send a heartbeat every 45 s
const MAX_SAVE_BYTES = 512 * 1024

const ROOM_RE = /^[A-Z0-9]{4,8}$/
const FRIEND_RE = /^[A-Z0-9]{6,8}$/
const SAVE_RE = /^[A-Za-z0-9_-]{20,40}$/

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  })

const store = (name: string) => getStore({ name, consistency: "strong" })
const clean = (v: unknown, max: number) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, max)
const int = (v: unknown, lo: number, hi: number, d: number) => {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d
}
async function body(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = await req.json()
    return b && typeof b === "object" && !Array.isArray(b) ? b : null
  } catch {
    return null
  }
}

async function rooms(req: Request, url: URL) {
  const s = store("rooms")
  if (req.method === "GET") {
    const now = Date.now()
    const { blobs } = await s.list()
    const out = []
    for (const b of blobs.slice(0, 60)) {
      const r = (await s.get(b.key, { type: "json" })) as { t?: number } | null
      if (!r || !r.t || now - r.t > ROOM_TTL) {
        await s.delete(b.key)
        continue
      }
      out.push(r)
    }
    out.sort((a: any, b: any) => b.t - a.t)
    return json({ rooms: out.slice(0, 30) })
  }
  if (req.method === "POST") {
    const b = await body(req)
    const code = String(b?.code ?? "")
    if (!ROOM_RE.test(code)) return json({ error: "bad code" }, 400)
    const room = {
      code,
      host: clean(b?.host, 16) || "Player",
      mode: clean(b?.mode, 12) || "any",
      players: int(b?.players, 1, 4, 1),
      max: int(b?.max, 2, 4, 4),
      t: Date.now(),
    }
    await s.setJSON(code, room)
    return json({ ok: true })
  }
  if (req.method === "DELETE") {
    const code = url.searchParams.get("code") || ""
    if (!ROOM_RE.test(code)) return json({ error: "bad code" }, 400)
    await s.delete(code)
    return json({ ok: true })
  }
  return json({ error: "method not allowed" }, 405)
}

async function presence(req: Request, url: URL) {
  const s = store("presence")
  if (req.method === "GET") {
    const codes = (url.searchParams.get("codes") || "")
      .split(",")
      .map((c) => c.trim())
      .filter((c) => FRIEND_RE.test(c))
      .slice(0, 50)
    const now = Date.now()
    const friends: Record<string, unknown> = {}
    await Promise.all(
      codes.map(async (c) => {
        const p = (await s.get(c, { type: "json" })) as { name: string; level: number; room: string | null; t: number } | null
        friends[c] = p ? { name: p.name, level: p.level, room: now - p.t < ONLINE_TTL ? p.room : null, online: now - p.t < ONLINE_TTL } : null
      }),
    )
    return json({ friends })
  }
  if (req.method === "POST") {
    const b = await body(req)
    const code = String(b?.code ?? "")
    if (!FRIEND_RE.test(code)) return json({ error: "bad code" }, 400)
    const room = typeof b?.room === "string" && ROOM_RE.test(b.room) ? b.room : null
    await s.setJSON(code, { name: clean(b?.name, 16) || "Player", level: int(b?.level, 1, 9999, 1), room, t: Date.now() })
    return json({ ok: true })
  }
  return json({ error: "method not allowed" }, 405)
}

async function save(req: Request, id: string) {
  if (!SAVE_RE.test(id)) return json({ error: "bad id" }, 400)
  const s = store("saves")
  if (req.method === "GET") {
    const data = await s.get(id, { type: "json" })
    if (!data) return json({ error: "not found" }, 404)
    return json({ save: data })
  }
  if (req.method === "PUT") {
    const text = await req.text()
    if (text.length > MAX_SAVE_BYTES) return json({ error: "too big" }, 413)
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      return json({ error: "bad save" }, 400)
    }
    if (!data || typeof data !== "object" || !Array.isArray((data as { owned?: unknown }).owned)) return json({ error: "bad save" }, 400)
    await s.setJSON(id, data)
    return json({ ok: true })
  }
  return json({ error: "method not allowed" }, 405)
}

// ---------- accounts: username + password, progress kept on the server ----------
//   POST /api/account/register  { user, pass, save? } -> { token, user }
//   POST /api/account/login     { user, pass }        -> { token, user, save, t }
//   GET  /api/account/save      (Bearer token)        -> { user, save, t }
//   PUT  /api/account/save      (Bearer token) body: the save object
//   POST /api/account/logout    (Bearer token)
const USER_RE = /^[A-Za-z0-9_ء-ي٠-٩]{3,16}$/
const SESSION_TTL = 180 * 24 * 3600 * 1000
const LOCK_FAILS = 8
const LOCK_MS = 15 * 60 * 1000

type User = { user: string; salt: string; hash: string; created: number; fails?: number; failT?: number }

const userKey = (u: string) => encodeURIComponent(u.toLowerCase())
const hashPass = (pass: string, salt: string) => scryptSync(pass, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex")
const okSave = (d: unknown) => !!d && typeof d === "object" && !Array.isArray(d) && Array.isArray((d as { owned?: unknown }).owned)

async function session(req: Request): Promise<string | null> {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get("authorization") || "")
  if (!m) return null
  const s = (await store("sessions").get(m[1], { type: "json" })) as { key: string; t: number } | null
  if (!s || Date.now() - s.t > SESSION_TTL) return null
  return s.key
}
async function newSession(key: string) {
  const token = randomBytes(32).toString("hex")
  await store("sessions").setJSON(token, { key, t: Date.now() })
  return token
}
async function putSave(key: string, data: unknown) {
  const t = Date.now()
  await store("account-saves").setJSON(key, { save: data, t })
  return t
}

async function account(req: Request, action: string) {
  const users = store("users")
  if (action === "register" && req.method === "POST") {
    const b = await body(req)
    const user = String(b?.user ?? "").trim()
    const pass = String(b?.pass ?? "")
    if (!USER_RE.test(user)) return json({ error: "bad user" }, 400)
    if (pass.length < 4 || pass.length > 64) return json({ error: "bad pass" }, 400)
    const key = userKey(user)
    const salt = randomBytes(16).toString("hex")
    const rec: User = { user, salt, hash: hashPass(pass, salt), created: Date.now() }
    const w = await users.setJSON(key, rec, { onlyIfNew: true })
    if (!w.modified) return json({ error: "taken" }, 409)
    if (okSave(b?.save)) await putSave(key, b!.save)
    return json({ token: await newSession(key), user })
  }
  if (action === "login" && req.method === "POST") {
    const b = await body(req)
    const user = String(b?.user ?? "").trim()
    const pass = String(b?.pass ?? "")
    if (!USER_RE.test(user) || !pass) return json({ error: "wrong" }, 401)
    const key = userKey(user)
    const rec = (await users.get(key, { type: "json" })) as User | null
    if (!rec) return json({ error: "wrong" }, 401)
    const now = Date.now()
    if ((rec.fails || 0) >= LOCK_FAILS && now - (rec.failT || 0) < LOCK_MS) return json({ error: "locked" }, 429)
    const good = timingSafeEqual(Buffer.from(hashPass(pass, rec.salt), "hex"), Buffer.from(rec.hash, "hex"))
    if (!good) {
      const fails = now - (rec.failT || 0) < LOCK_MS ? (rec.fails || 0) + 1 : 1
      await users.setJSON(key, { ...rec, fails, failT: now })
      return json({ error: "wrong" }, 401)
    }
    if (rec.fails) await users.setJSON(key, { ...rec, fails: 0, failT: 0 })
    const sv = (await store("account-saves").get(key, { type: "json" })) as { save: unknown; t: number } | null
    return json({ token: await newSession(key), user: rec.user, save: sv ? sv.save : null, t: sv ? sv.t : 0 })
  }
  if (action === "save") {
    const key = await session(req)
    if (!key) return json({ error: "login" }, 401)
    if (req.method === "GET") {
      const rec = (await users.get(key, { type: "json" })) as User | null
      if (!rec) return json({ error: "login" }, 401)
      const sv = (await store("account-saves").get(key, { type: "json" })) as { save: unknown; t: number } | null
      return json({ user: rec.user, save: sv ? sv.save : null, t: sv ? sv.t : 0 })
    }
    if (req.method === "PUT") {
      const text = await req.text()
      if (text.length > MAX_SAVE_BYTES) return json({ error: "too big" }, 413)
      let data: unknown
      try {
        data = JSON.parse(text)
      } catch {
        return json({ error: "bad save" }, 400)
      }
      if (!okSave(data)) return json({ error: "bad save" }, 400)
      return json({ ok: true, t: await putSave(key, data) })
    }
    return json({ error: "method not allowed" }, 405)
  }
  if (action === "logout" && req.method === "POST") {
    const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get("authorization") || "")
    if (m) await store("sessions").delete(m[1])
    return json({ ok: true })
  }
  return json({ error: "not found" }, 404)
}

export default async (req: Request) => {
  const url = new URL(req.url)
  const origin = req.headers.get("origin")
  if (origin && req.method !== "GET" && new URL(origin).host !== url.host) return json({ error: "forbidden" }, 403)
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean)
  try {
    if (parts[0] === "rooms" && parts.length === 1) return await rooms(req, url)
    if (parts[0] === "presence" && parts.length === 1) return await presence(req, url)
    if (parts[0] === "save" && parts.length === 2) return await save(req, parts[1])
    if (parts[0] === "account" && parts.length === 2) return await account(req, parts[1])
    return json({ error: "not found" }, 404)
  } catch (err) {
    console.error(err)
    return json({ error: "server error" }, 500)
  }
}

export const config: Config = {
  path: "/api/*",
  rateLimit: { windowLimit: 120, windowSize: 60, aggregateBy: ["ip", "domain"] },
}
