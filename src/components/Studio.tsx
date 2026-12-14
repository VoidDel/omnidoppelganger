import { Suspense, useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { fold } from "../lib/fold";
import type { Envelope, JobSnapshot, SessionItem, Status } from "../lib/types";
import { lazyWithRetry } from "./Guard";
import { Transcript } from "./Transcript";
import type { QuotePayload } from "./Composer";
import "../styles/studio.css";

const Terminal = lazyWithRetry(() => import("./TerminalPane"));
const modes = { split: "分身", preview: "预览", runtime: "运行环境" };
const drafts = new Map<string, string>();
const statuses: Record<Status, string> = { idle: "空闲", running: "运行中", waiting_approval: "待审批" };

export function readLayout(key: string) {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
}
export function saveLayout(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Private browsing */ }
}

export function previewUrl(raw: string) {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

function Preview({ workspace }: { workspace: string }) {
  const key = "odg.preview." + workspace;
  const [address, setAddress] = useState(() => readLayout(key) || "http://localhost:5173/");
  const [page, setPage] = useState<{ url: string; revision: number }>();
  const [invalid, setInvalid] = useState(false);
  return <>
    <form className="studio-line" onSubmit={(event) => {
      event.preventDefault();
      const url = previewUrl(address);
      setInvalid(!url);
      if (!url) return;
      saveLayout(key, new URL(url).origin + "/");
      setPage((prev) => ({ url, revision: (prev?.revision ?? 0) + 1 }));
    }}>
      <input aria-label="本地服务地址" value={address} onChange={(e) => setAddress(e.target.value)} />
      <button className="button small primary">{page?.url === address ? "刷新" : "打开"}</button>
    </form>
    {invalid && <p role="alert">仅支持 http://localhost 或 http://127.0.0.1 的本地服务。</p>}
    {!page ? <p>在运行环境的终端里启动服务，然后输入本地地址。每个工作树单独记住主机和端口。</p> : <>
      <iframe title="本地服务预览" key={page.revision} src={page.url} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" />
      <div className="studio-line">
        <button className="button small outline" onClick={() => void api.openExternal(page.url)}>用浏览器打开</button>
        <button className="button small outline" onClick={() => setPage(undefined)}>关闭预览</button>
      </div>
    </>}
  </>;
}

interface Props {
  active: SessionItem;
  sessions: SessionItem[];
  onOpen: (id: string) => void;
  onError: (error: unknown) => void;
  onQuote: (input: QuotePayload) => void;
}

function Peer({ peer, sessions, onOpen, onError }: Omit<Props, "active" | "onQuote"> & { peer: SessionItem }) {
  const id = peer.id;
  const [events, setEvents] = useState<Envelope[] | null>(null);
  const [draft, setDraft] = useState(() => drafts.get(id) ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const rows = useMemo(() => fold(events ?? []), [events]);
  useEffect(() => {
    let disposed = false;
    let ready = false;
    const pending: Envelope[] = [];
    const stop = api.onSessionEvent((e) => {
      if (disposed || e.session_id !== id || e.kind !== "log") return;
      if (!ready) pending.push(e.envelope);
      else setEvents((old) => old && e.envelope.seq > (old[old.length - 1]?.seq ?? -1) ? [...old, e.envelope] : old);
    });
    stop.then(() => disposed ? null : api.peekSession(id)).then((view) => {
      if (disposed || !view) return;
      const last = view.events[view.events.length - 1]?.seq ?? -1;
      setEvents([...view.events, ...pending.filter((event) => event.seq > last)]);
      ready = true;
    }).catch((err) => { if (!disposed) setError(String(err)); });
    return () => { disposed = true; void stop.then((unlisten) => unlisten(), () => undefined); };
  }, [id]);
  return <>
    <div className="studio-line"><span>{statuses[peer.status]} · {peer.model}</span>
      <button className="button small outline" onClick={() => onOpen(id)}>转到主窗</button>
    </div>
    {error ? <p role="alert">{error}</p> : events ? <>
      <Transcript sessionId={id} rows={rows} queued={[]} status={peer.status} mode={peer.mode}
        origin={peer.parent ? "agent" : peer.schedule ? "schedule" : "user"} sessions={sessions} copied={0} frozen={false}
        onOpen={onOpen} onDecide={(tool, decision) => void api.resolveApproval(id, tool, decision).catch(onError)}
        onAnswer={(tool, replies) => void api.answerQuestions(id, tool, replies).catch(onError)}
        onUndo={(turn) => void api.undoTurn(id, turn).catch(onError)} />
      {!peer.parent && <form className="studio-line" onSubmit={async (e) => {
        e.preventDefault();
        if (!draft.trim() || sending || peer.status !== "idle") return;
        setSending(true);
        try { await api.sendMessage(id, draft.trim()); drafts.delete(id); setDraft(""); } catch (err) { onError(err); } finally { setSending(false); }
      }}>
        <textarea aria-label="副窗消息" placeholder="发给这个分身…" rows={2} value={draft} disabled={sending} onChange={(e) => { setDraft(e.target.value); drafts.set(id, e.target.value); }} />
        {peer.status === "idle" ? <button className="button small primary" disabled={sending || !draft.trim()}>发送</button> :
          <button type="button" className="button small outline" onClick={() => void api.cancelTurn(id).catch(onError)}>停止</button>}
      </form>}
    </> : <p>正在读取会话…</p>}
  </>;
}

function Runtime({ active, onError, onQuote }: Pick<Props, "active" | "onError" | "onQuote">) {
  const [jobs, setJobs] = useState<JobSnapshot[]>([]);
  const [terminal, setTerminal] = useState(false);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const next = await api.listJobs(active.id);
        if (disposed) return;
        setJobs(next.filter((job) => job.running));
        timer = setTimeout(update, 3000);
      } catch (e) { if (!disposed) onError(e); }
    }
    void update();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active.id, onError]);
  return <>
    <p className="mono">{active.workspace}</p>
    <span>分身后台进程 · {jobs.length}</span>
    {jobs.map((job) => <div className="studio-line" key={job.id}>
      <code>{job.command}</code>
      <button className="button small outline" onClick={() => void api.stopJob(active.id, job.id).then(() => setJobs((prev) => prev.filter((j) => j.id !== job.id)), onError)}>停止</button>
    </div>)}
    {terminal ? <div className="side-terminal-host"><Suspense fallback="正在打开终端…"><Terminal sessionId={active.id} onSendToChat={onQuote} onError={onError} /></Suspense></div> :
      <button className="button small outline" onClick={() => setTerminal(true)}>打开此工作树终端</button>}
  </>;
}

export function Studio({ active, sessions, onOpen, onError, onQuote }: Props) {
  const key = "odg.studio." + active.workspace;
  const [mode, setMode] = useState<keyof typeof modes>(() => {
    const saved = readLayout(key);
    return saved === "preview" || saved === "runtime" ? saved : "split";
  });
  const [peerId, setPeerId] = useState(() => readLayout(key + ".peer"));
  const [targetId, setTargetId] = useState(() => readLayout(key + ".target"));
  const peers = sessions.filter((s) => s.id !== active.id && !s.aside);
  const root = (s: SessionItem) => s.worktree?.origin ?? s.workspace;
  const related = new Set([active.workspace, root(active)]);
  for (let level = 0; level < 3; level++) {
    for (const s of sessions) if (related.has(root(s)) || related.has(s.workspace)) {
      related.add(root(s)); related.add(s.workspace);
    }
  }
  const runtime = mode !== "split";
  const options = runtime ? [active, ...peers.filter((s) => related.has(s.workspace))] : peers;
  const target = options.find((s) => s.id === (runtime ? targetId : peerId)) ?? (runtime ? active : undefined);
  return <section className="studio">
    <div className="studio-tabs">{(Object.keys(modes) as (keyof typeof modes)[]).map((m) =>
      <button key={m} aria-pressed={m === mode} onClick={() => { setMode(m); saveLayout(key, m); }}>{modes[m]}</button>)}</div>
    <select aria-label={runtime ? "选择运行环境" : "选择副窗分身"} value={target?.id ?? ""} onChange={(e) => {
      const id = e.target.value;
      if (runtime) setTargetId(id); else setPeerId(id);
      saveLayout(key + (runtime ? ".target" : ".peer"), id);
    }}>
      {!runtime && <option value="">选择另一个分身…</option>}
      {options.map((s) => <option key={s.id} value={s.id}>{s.worktree?.branch ?? s.workspace.split(/[\\/]/).pop()} · {s.title || s.model} · {statuses[s.status]}</option>)}
    </select>
    {!target ? <p>{peers.length ? "选择分身后可在右侧查看对话、回复和审批。拖动左边缘调整分屏宽度。" : "再创建一个会话，即可并排工作。"}</p> :
      mode === "split" ? <Peer key={target.id} peer={target} sessions={sessions} onOpen={onOpen} onError={onError} /> :
      mode === "preview" ? <Preview key={target.workspace} workspace={target.workspace} /> :
      <Runtime key={target.id} active={target} onQuote={onQuote} onError={onError} />}
  </section>;
}
