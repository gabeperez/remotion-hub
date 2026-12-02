/**
 * A tiny DNS server so other devices on the tailnet can type `re.motion` (or any
 * name in projects.json `tailnetNames`) and reach this Mac.
 *
 * Tailscale split DNS sends queries for those names here (admin console → DNS →
 * Add nameserver → Custom → this Mac's 100.x address, restricted to the domain).
 * It answers A / AAAA with this Mac's Tailscale addresses and REFUSES everything
 * else, so it can't be used as a general resolver. Tailscale Serve then accepts
 * the phone's connection on port 80 and hands it to the hub.
 */
type Addrs = { v4: string | null; v6: string | null };

const encodeV4 = (ip: string) => Buffer.from(ip.split(".").map(Number));
const encodeV6 = (ip: string) => {
  const [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const groups = [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  const b = Buffer.alloc(16);
  groups.forEach((g, i) => b.writeUInt16BE(parseInt(g || "0", 16), i * 2));
  return b;
};

/** Parse the question name + type from a query; null if malformed. */
const parseQuestion = (msg: Buffer) => {
  if (msg.length < 12) return null;
  const qd = msg.readUInt16BE(4);
  if (qd !== 1) return null;
  let o = 12;
  const labels: string[] = [];
  while (o < msg.length) {
    const len = msg[o];
    if (len === 0) {
      o++;
      break;
    }
    if (len > 63 || o + 1 + len > msg.length) return null;
    labels.push(msg.subarray(o + 1, o + 1 + len).toString("ascii"));
    o += 1 + len;
  }
  if (o + 4 > msg.length) return null;
  return { name: labels.join(".").toLowerCase(), type: msg.readUInt16BE(o), qEnd: o + 4 };
};

const respond = (msg: Buffer, names: string[], addrs: Addrs): Buffer | null => {
  const q = parseQuestion(msg);
  if (!q) return null;
  const known = names.includes(q.name);
  const A = 1;
  const AAAA = 28;
  const rdata = known && q.type === A && addrs.v4 ? encodeV4(addrs.v4) : known && q.type === AAAA && addrs.v6 ? encodeV6(addrs.v6) : null;
  const header = Buffer.alloc(12);
  msg.copy(header, 0, 0, 2); // id
  const rd = msg[2] & 0x01;
  // QR=1, AA=1 for our names; RCODE 0 (NOERROR, maybe no answer) or 5 (REFUSED).
  header[2] = 0x80 | (known ? 0x04 : 0) | rd;
  header[3] = known ? 0x00 : 0x05;
  header.writeUInt16BE(1, 4); // QDCOUNT
  header.writeUInt16BE(rdata ? 1 : 0, 6); // ANCOUNT
  const question = msg.subarray(12, q.qEnd);
  if (!rdata) return Buffer.concat([header, question]);
  const answer = Buffer.alloc(12);
  answer.writeUInt16BE(0xc00c, 0); // pointer to the question name
  answer.writeUInt16BE(q.type, 2);
  answer.writeUInt16BE(1, 4); // IN
  answer.writeUInt32BE(60, 6); // TTL
  answer.writeUInt16BE(rdata.length, 10);
  return Buffer.concat([header, question, answer, rdata]);
};

export const startTailnetDns = async (opts: { names: () => string[]; addrs: () => Addrs; port?: number }) => {
  const port = opts.port ?? 53;
  try {
    const sock = await Bun.udpSocket({
      port,
      socket: {
        data(s, buf, rport, raddr) {
          try {
            const out = respond(Buffer.from(buf), opts.names().map((n) => n.toLowerCase()), opts.addrs());
            if (out) s.send(out, rport, raddr);
          } catch {
            /* ignore malformed packets */
          }
        },
      },
    });
    console.log(`tailnet DNS on :${port} for ${opts.names().join(", ")}`);
    return sock;
  } catch (e) {
    console.error(`tailnet DNS couldn't bind :${port}:`, (e as Error).message);
    return null;
  }
};

// Exposed for tests.
export const _respond = respond;
