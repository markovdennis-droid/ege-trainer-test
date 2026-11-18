/* ============================================================
   Проверка происхождения уведомлений ЮKassa.

   ЮKassa НЕ подписывает уведомления криптографически. Единственная
   штатная защита — приём POST только с их сетей + обязательная
   перепроверка платежа через API. Оба механизма обязательны:
   без них любой человек в интернете может отправить на вебхук
   «payment.succeeded» и получить код доступа бесплатно.

   Актуальный список сетей: https://yookassa.ru/developers/using-api/webhooks
   Если ЮKassa его изменит — правится здесь, в одном месте.
   ============================================================ */

const net = require("net");

const YOOKASSA_NETS = [
  "185.71.76.0/27",
  "185.71.77.0/27",
  "77.75.153.0/25",
  "77.75.156.11/32",
  "77.75.156.35/32",
  "77.75.154.128/25",
  "2a02:5180::/32",
];

/* Локальные адреса — чтобы можно было прогнать тест с самой машины. */
const LOCAL = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = (n * 256) + v;
  }
  return n;
}

function ipv6ToBigInt(ip) {
  // Разворачиваем "::" и приводим к 8 группам по 16 бит.
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) {
    const v = parseInt(g || "0", 16);
    if (Number.isNaN(v) || v < 0 || v > 0xffff) return null;
    n = (n << 16n) | BigInt(v);
  }
  return n;
}

function inCidr(ip, cidr) {
  const [base, bitsRaw] = cidr.split("/");
  const bits = Number(bitsRaw);

  if (net.isIPv4(base)) {
    const a = ipv4ToInt(ip);
    const b = ipv4ToInt(base);
    if (a === null || b === null) return false;
    if (bits === 0) return true;
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return ((a & mask) >>> 0) === ((b & mask) >>> 0);
  }

  const a = ipv6ToBigInt(ip);
  const b = ipv6ToBigInt(base);
  if (a === null || b === null) return false;
  const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);
  return (a & mask) === (b & mask);
}

/* Railway отдаёт клиентский адрес как ::ffff:1.2.3.4 — приводим к обычному виду. */
function normalize(ip) {
  if (!ip) return "";
  const s = String(ip).trim();
  const m = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return m ? m[1] : s;
}

function isYooKassaIp(rawIp) {
  const ip = normalize(rawIp);
  if (!ip) return false;
  if (LOCAL.includes(ip)) return true;
  if (!net.isIP(ip)) return false;
  return YOOKASSA_NETS.some(cidr => {
    const isV6Cidr = cidr.includes(":");
    if (isV6Cidr !== (net.isIPv6(ip) === true)) return false;
    return inCidr(ip, cidr);
  });
}

/* Express-мидлвара. Требует app.set("trust proxy", true) — иначе за
   прокси Railway сюда придёт адрес балансировщика, а не отправителя. */
function requireYooKassaIp(req, res, next) {
  if (process.env.WEBHOOK_IP_CHECK === "off") {
    console.warn("Вебхук: проверка IP ОТКЛЮЧЕНА (WEBHOOK_IP_CHECK=off). Так работать нельзя.");
    return next();
  }
  if (isYooKassaIp(req.ip)) return next();
  console.warn("Вебхук: ОТКЛОНЁН запрос с чужого адреса", req.ip,
    "| User-Agent:", req.headers["user-agent"] || "?");
  return res.status(403).json({ error: "forbidden" });
}

module.exports = { requireYooKassaIp, isYooKassaIp, YOOKASSA_NETS };
