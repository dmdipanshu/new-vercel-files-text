"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";

type ConnectionRole = "offerer" | "answerer" | null;
type ReceivedFile = {
  id: string;
  name: string;
  size: number;
  mime: string;
  url: string;
  receivedAt: number;
};
type IncomingFile = {
  id: string;
  name: string;
  size: number;
  mime: string;
  chunks: ArrayBuffer[];
  received: number;
};
type WireMessage =
  | { type: "text"; text: string; updatedAt: number }
  | { type: "file-start"; id: string; name: string; size: number; mime: string }
  | { type: "file-end"; id: string }
  | { type: "file-error"; id: string; message: string }
  | { type: "ping" };

type SavedDraft = { text: string; updatedAt: number };

const DRAFT_KEY = "quickshare-local-draft-v2";
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const CHUNK_BYTES = 16 * 1024;
const BUFFER_HIGH_WATER = 1024 * 1024;
const BUFFER_LOW_WATER = 256 * 1024;

function encodeSignal(description: RTCSessionDescription | RTCSessionDescriptionInit) {
  const bytes = new TextEncoder().encode(JSON.stringify({ type: description.type, sdp: description.sdp }));
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeSignal(value: string): RTCSessionDescriptionInit {
  const normalized = value.trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!normalized || normalized.length > 100_000) throw new Error("Paste a valid connection code first.");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as RTCSessionDescriptionInit;
  if ((parsed.type !== "offer" && parsed.type !== "answer") || typeof parsed.sdp !== "string") {
    throw new Error("That code is not a valid QuickShare connection code.");
  }
  return parsed;
}

function waitForIceGathering(peer: RTCPeerConnection) {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      if (peer.iceGatheringState === "complete") {
        peer.removeEventListener("icegatheringstatechange", finish);
        resolve();
      }
    };
    peer.addEventListener("icegatheringstatechange", finish);
    window.setTimeout(() => {
      peer.removeEventListener("icegatheringstatechange", finish);
      resolve();
    }, 18_000);
  });
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileGlyph(name: string) {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(extension)) return "IMG";
  if (extension === "pdf") return "PDF";
  if (["zip", "rar", "7z", "tar"].includes(extension)) return "ZIP";
  if (["doc", "docx", "odt"].includes(extension)) return "DOC";
  if (["xls", "xlsx", "csv"].includes(extension)) return "XLS";
  if (["mp3", "wav", "mp4", "mov"].includes(extension)) return "MED";
  return "FILE";
}

function loadDraft(): SavedDraft {
  try {
    const value = localStorage.getItem(DRAFT_KEY);
    if (value) {
      const parsed = JSON.parse(value) as SavedDraft;
      if (typeof parsed.text === "string" && typeof parsed.updatedAt === "number") return parsed;
    }
  } catch {
    // Ignore unavailable or invalid browser storage and start with an empty draft.
  }
  return { text: "", updatedAt: 0 };
}

export default function HomePage() {
  const [content, setContent] = useState("");
  const [updatedAt, setUpdatedAt] = useState(0);
  const [role, setRole] = useState<ConnectionRole>(null);
  const [offerCode, setOfferCode] = useState("");
  const [answerCode, setAnswerCode] = useState("");
  const [signalInput, setSignalInput] = useState("");
  const [connectionState, setConnectionState] = useState("Not connected");
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [receivedFiles, setReceivedFiles] = useState<ReceivedFile[]>([]);
  const [sendingFile, setSendingFile] = useState("");
  const [dragging, setDragging] = useState(false);
  const [localSaved, setLocalSaved] = useState(false);
  const peerRef = useRef<RTCPeerConnection | null>(null);
  const channelRef = useRef<RTCDataChannel | null>(null);
  const incomingRef = useRef<Map<string, IncomingFile>>(new Map());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textTimerRef = useRef<number | null>(null);
  const ignoreRemoteRef = useRef(false);
  const currentTextRef = useRef("");
  const currentUpdatedAtRef = useRef(0);
  const connectedRef = useRef(false);

  const setConnection = useCallback((isConnected: boolean, label?: string) => {
    connectedRef.current = isConnected;
    setConnected(isConnected);
    if (label) setConnectionState(label);
    else setConnectionState(isConnected ? "Connected directly" : "Not connected");
  }, []);

  useEffect(() => {
    const draft = loadDraft();
    currentTextRef.current = draft.text;
    currentUpdatedAtRef.current = draft.updatedAt;
    setContent(draft.text);
    setUpdatedAt(draft.updatedAt);
    setLocalSaved(true);
  }, []);

  useEffect(() => () => {
    if (textTimerRef.current) window.clearTimeout(textTimerRef.current);
    channelRef.current?.close();
    peerRef.current?.close();
    receivedFiles.forEach((file) => URL.revokeObjectURL(file.url));
  // Received object URLs are intentionally cleaned up when the page is closed.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sendWireMessage = useCallback((message: WireMessage) => {
    const channel = channelRef.current;
    if (!channel || channel.readyState !== "open") return false;
    try {
      channel.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }, []);

  const attachDataChannel = useCallback((channel: RTCDataChannel) => {
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = BUFFER_LOW_WATER;
    channelRef.current = channel;

    channel.onopen = () => {
      setConnection(true, "Connected directly · encrypted peer-to-peer");
      sendWireMessage({ type: "text", text: currentTextRef.current, updatedAt: currentUpdatedAtRef.current });
      setNotice("Secure direct connection is ready. Text and files move between the two browsers.");
      setError("");
    };
    channel.onclose = () => setConnection(false, "Connection closed");
    channel.onerror = () => {
      setConnection(false, "Connection error");
      setError("The direct connection had an error. Try creating a new connection code.");
    };
    channel.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      if (event.data instanceof ArrayBuffer) {
        for (const item of incomingRef.current.values()) {
          item.chunks.push(event.data);
          item.received += event.data.byteLength;
          break;
        }
        return;
      }

      let message: WireMessage;
      try {
        message = JSON.parse(String(event.data)) as WireMessage;
      } catch {
        return;
      }

      if (message.type === "text") {
        if (message.updatedAt > currentUpdatedAtRef.current) {
          ignoreRemoteRef.current = true;
          currentTextRef.current = message.text;
          currentUpdatedAtRef.current = message.updatedAt;
          setContent(message.text);
          setUpdatedAt(message.updatedAt);
          try {
            localStorage.setItem(DRAFT_KEY, JSON.stringify({ text: message.text, updatedAt: message.updatedAt }));
            setLocalSaved(true);
          } catch {
            setLocalSaved(false);
          }
          window.setTimeout(() => { ignoreRemoteRef.current = false; }, 0);
        }
      } else if (message.type === "file-start") {
        incomingRef.current.set(message.id, {
          id: message.id,
          name: message.name,
          size: message.size,
          mime: message.mime || "application/octet-stream",
          chunks: [],
          received: 0,
        });
        setNotice(`Receiving ${message.name}…`);
      } else if (message.type === "file-end") {
        const incoming = incomingRef.current.get(message.id);
        if (!incoming) return;
        const blob = new Blob(incoming.chunks, { type: incoming.mime });
        const url = URL.createObjectURL(blob);
        setReceivedFiles((previous) => [{
          id: incoming.id,
          name: incoming.name,
          size: incoming.size,
          mime: incoming.mime,
          url,
          receivedAt: Date.now(),
        }, ...previous]);
        incomingRef.current.delete(message.id);
        setNotice(`Received ${incoming.name}. It is ready to download.`);
      } else if (message.type === "file-error") {
        incomingRef.current.delete(message.id);
        setError(`File transfer failed: ${message.message}`);
      }
    };
  }, [sendWireMessage, setConnection]);

  const createPeer = useCallback(() => {
    channelRef.current?.close();
    peerRef.current?.close();
    incomingRef.current.clear();
    setConnection(false, "Connecting…");
    setError("");
    setNotice("");

    const peer = new RTCPeerConnection({
      iceServers: [
        { urls: "stun:stun.l.google.com:19302" },
        { urls: "stun:stun1.l.google.com:19302" },
      ],
    });
    peerRef.current = peer;
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "connected") setConnection(true, "Connected directly · encrypted peer-to-peer");
      if (peer.connectionState === "failed") {
        setConnection(false, "Connection failed");
        setError("Your network may block direct peer-to-peer connections. Try another network or disable a restrictive VPN/firewall.");
      }
      if (peer.connectionState === "disconnected") setConnection(false, "Reconnecting…");
      if (peer.connectionState === "closed") setConnection(false, "Connection closed");
    };
    peer.ondatachannel = (event) => attachDataChannel(event.channel);
    return peer;
  }, [attachDataChannel, setConnection]);

  const createOffer = async () => {
    setBusy(true);
    setError("");
    setNotice("Preparing a secure connection code…");
    setAnswerCode("");
    try {
      const peer = createPeer();
      const channel = peer.createDataChannel("quickshare", { ordered: true });
      attachDataChannel(channel);
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await waitForIceGathering(peer);
      if (!peer.localDescription) throw new Error("Could not create the connection code.");
      const code = encodeSignal(peer.localDescription);
      setOfferCode(code);
      setRole("offerer");
      setConnection(false, "Offer ready · waiting for the other laptop");
      setNotice("Copy this offer code to the other laptop. Keep this page open while pairing.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create an offer.");
      setConnection(false);
    } finally {
      setBusy(false);
    }
  };

  const createAnswer = async () => {
    setBusy(true);
    setError("");
    setNotice("Checking the offer and preparing your reply…");
    setOfferCode("");
    setAnswerCode("");
    try {
      const offer = decodeSignal(signalInput);
      if (offer.type !== "offer") throw new Error("This is an answer code. Paste the offer code from the first laptop instead.");
      const peer = createPeer();
      await peer.setRemoteDescription(offer);
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);
      await waitForIceGathering(peer);
      if (!peer.localDescription) throw new Error("Could not create the answer code.");
      const code = encodeSignal(peer.localDescription);
      setAnswerCode(code);
      setRole("answerer");
      setConnection(false, "Answer ready · send it back to the first laptop");
      setNotice("Copy this answer code and paste it on the first laptop. Keep this page open.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create an answer.");
      setConnection(false);
    } finally {
      setBusy(false);
    }
  };

  const connectWithAnswer = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = decodeSignal(signalInput);
      if (answer.type !== "answer") throw new Error("This is an offer code. Paste the answer code from the second laptop instead.");
      const peer = peerRef.current;
      if (!peer || role !== "offerer") throw new Error("Create an offer on this laptop first, then paste the answer code here.");
      await peer.setRemoteDescription(answer);
      setConnection(false, "Answer accepted · connecting…");
      setNotice("Answer accepted. The direct connection is being established.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not connect.");
    } finally {
      setBusy(false);
    }
  };

  const onTextChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const nextText = event.target.value;
    const now = Date.now();
    currentTextRef.current = nextText;
    currentUpdatedAtRef.current = now;
    setContent(nextText);
    setUpdatedAt(now);
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ text: nextText, updatedAt: now }));
      setLocalSaved(true);
    } catch {
      setLocalSaved(false);
    }
    if (!ignoreRemoteRef.current && textTimerRef.current) window.clearTimeout(textTimerRef.current);
    if (!ignoreRemoteRef.current) {
      textTimerRef.current = window.setTimeout(() => {
        sendWireMessage({ type: "text", text: currentTextRef.current, updatedAt: currentUpdatedAtRef.current });
      }, 90);
    }
  };

  const copyCode = async (code: string, label: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setNotice(`${label} copied. Send it to the other laptop.`);
      window.setTimeout(() => setCopied(false), 1700);
    } catch {
      setError("Clipboard permission was blocked. Select and copy the code manually.");
    }
  };

  const waitForBuffer = (channel: RTCDataChannel) => new Promise<void>((resolve) => {
    const check = () => {
      if (channel.readyState !== "open" || channel.bufferedAmount <= BUFFER_HIGH_WATER) resolve();
      else window.setTimeout(check, 30);
    };
    check();
  });

  const sendFile = async (file: File) => {
    const channel = channelRef.current;
    if (!channel || channel.readyState !== "open") {
      setError("Connect to the other laptop before sending files.");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError(`${file.name} is larger than the 25 MB per-file limit.`);
      return;
    }
    const id = crypto.randomUUID();
    setSendingFile(file.name);
    setError("");
    setNotice(`Sending ${file.name}…`);
    try {
      channel.send(JSON.stringify({ type: "file-start", id, name: file.name, size: file.size, mime: file.type || "application/octet-stream" } satisfies WireMessage));
      for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
        if (channel.readyState !== "open") throw new Error("The connection closed during this transfer.");
        await waitForBuffer(channel);
        const chunk = await file.slice(offset, offset + CHUNK_BYTES).arrayBuffer();
        channel.send(chunk);
      }
      channel.send(JSON.stringify({ type: "file-end", id } satisfies WireMessage));
      setNotice(`Sent ${file.name} successfully.`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Unknown transfer error.";
      sendWireMessage({ type: "file-error", id, message });
      setError(`Could not send ${file.name}: ${message}`);
    } finally {
      setSendingFile("");
    }
  };

  const handleSelectedFiles = async (files: FileList | File[]) => {
    for (const file of Array.from(files)) await sendFile(file);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const onDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    await handleSelectedFiles(event.dataTransfer.files);
  };

  const downloadFile = (file: ReceivedFile) => {
    const link = document.createElement("a");
    link.href = file.url;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const disconnect = () => {
    channelRef.current?.close();
    peerRef.current?.close();
    channelRef.current = null;
    peerRef.current = null;
    incomingRef.current.clear();
    setRole(null);
    setOfferCode("");
    setAnswerCode("");
    setSignalInput("");
    setConnection(false);
    setNotice("Disconnected. Your local draft remains saved on this device.");
  };

  const resetCodes = () => {
    disconnect();
    setError("");
    setNotice("Ready to pair with another device.");
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="QuickShare home">
          <span className="brand-icon">Q</span>
          <span>Quick<span>Share</span></span>
        </a>
        <div className={`connection-badge ${connected ? "online" : "offline"}`}>
          <i />{connectionState}
        </div>
      </header>

      <section className="intro">
        <div className="eyebrow"><span className="eyebrow-dot" /> NO ACCOUNT · NO DATABASE · NO CLOUD STORAGE</div>
        <h1>Share directly.<br /><span>Keep it yours.</span></h1>
        <p className="intro-copy">A simple text pad and file transfer between your own devices. Vercel hosts the website; your browsers connect directly to each other.</p>
        <div className="privacy-chips">
          <span>◈ Local draft storage</span><span>↔ Direct peer-to-peer</span><span>⌑ No server file archive</span>
        </div>
      </section>

      <section className="pairing-card">
        <div className="section-title-row">
          <div>
            <div className="section-kicker">STEP 1 · CONNECT DEVICES</div>
            <h2>Pair your laptops</h2>
          </div>
          <span className={`status-tag ${connected ? "connected" : ""}`}>{connected ? "CONNECTED" : "NOT PAIRED"}</span>
        </div>
        <p className="pairing-help">Open this same Vercel website on both laptops. Create an offer on one laptop, then exchange the short connection codes once.</p>

        <div className="pairing-grid">
          <div className="pairing-step">
            <div className="step-number">01</div>
            <h3>Start on laptop A</h3>
            <p>Create an offer and copy the generated code.</p>
            <button className="primary-button" onClick={createOffer} disabled={busy || connected}>
              {busy && !offerCode ? <span className="spinner" /> : null} Create offer code <span className="button-arrow">↗</span>
            </button>
            {offerCode && (
              <div className="code-area">
                <label htmlFor="offer-code">OFFER CODE · SEND TO LAPTOP B</label>
                <textarea id="offer-code" value={offerCode} readOnly rows={4} onFocus={(e) => e.currentTarget.select()} />
                <button className="copy-button" onClick={() => void copyCode(offerCode, "Offer code")}>{copied ? "Copied ✓" : "Copy offer code"}</button>
              </div>
            )}
          </div>

          <div className="pairing-step">
            <div className="step-number">02</div>
            <h3>Join on laptop B</h3>
            <p>Paste laptop A’s offer code, then create an answer.</p>
            <textarea className="signal-input" value={signalInput} onChange={(e) => setSignalInput(e.target.value)} placeholder="Paste the offer or answer code here…" rows={4} aria-label="Paste a connection code" />
            <div className="button-row">
              <button className="primary-button" onClick={createAnswer} disabled={busy || !signalInput.trim() || connected}>Create answer <span className="button-arrow">↗</span></button>
            </div>
            {answerCode && (
              <div className="code-area">
                <label htmlFor="answer-code">ANSWER CODE · SEND BACK TO LAPTOP A</label>
                <textarea id="answer-code" value={answerCode} readOnly rows={4} onFocus={(e) => e.currentTarget.select()} />
                <button className="copy-button" onClick={() => void copyCode(answerCode, "Answer code")}>Copy answer code</button>
              </div>
            )}
          </div>
        </div>

        <div className="finalize-row">
          <div>
            <strong>Back on laptop A?</strong>
            <span>Paste laptop B’s answer code here to finish pairing.</span>
          </div>
          <div className="finalize-controls">
            <input value={signalInput} onChange={(e) => setSignalInput(e.target.value)} placeholder="Paste answer code on laptop A" aria-label="Paste answer code on laptop A" />
            <button className="outline-button" onClick={connectWithAnswer} disabled={busy || role !== "offerer" || !signalInput.trim() || connected}>Connect</button>
          </div>
        </div>
        <div className="pairing-footer">
          <span>Keep both tabs open during the transfer.</span>
          <button onClick={resetCodes}>Reset / start over</button>
        </div>
        {notice && <div className="notice success-notice" role="status">{notice}</div>}
        {error && <div className="notice error-notice" role="alert">{error}</div>}
      </section>

      <section className="workspace-grid">
        <article className="panel text-panel">
          <div className="panel-heading">
            <div><div className="section-kicker">LIVE TEXT PAD</div><h2>Shared text</h2></div>
            <div className={`save-state ${localSaved ? "saved" : "unsaved"}`}><i />{localSaved ? "Saved on this device" : "Local save unavailable"}</div>
          </div>
          <p className="panel-description">Your draft is saved in this browser. When connected, edits sync directly to the other laptop.</p>
          <textarea className="shared-textarea" value={content} onChange={onTextChange} placeholder="Type or paste text here…\n\nWhen your two laptops are connected, the text is sent directly between them." spellCheck={false} />
          <div className="text-toolbar">
            <span>{content.length.toLocaleString()} characters</span>
            <div>
              <button className="text-action" onClick={() => { void navigator.clipboard.writeText(content).then(() => setNotice("Text copied to clipboard.")).catch(() => setError("Clipboard permission was blocked.")); }}>Copy text</button>
              <button className="text-action danger" onClick={() => {
                const now = Date.now();
                currentTextRef.current = "";
                currentUpdatedAtRef.current = now;
                setContent("");
                setUpdatedAt(now);
                try {
                  localStorage.setItem(DRAFT_KEY, JSON.stringify({ text: "", updatedAt: now }));
                  setLocalSaved(true);
                } catch {
                  setLocalSaved(false);
                }
                sendWireMessage({ type: "text", text: "", updatedAt: now });
              }}>Clear</button>
            </div>
          </div>
        </article>

        <article className="panel files-panel">
          <div className="panel-heading">
            <div><div className="section-kicker">DIRECT FILE TRANSFER</div><h2>Send & receive</h2></div>
            <span className="file-count">{receivedFiles.length} RECEIVED</span>
          </div>
          <p className="panel-description">Select a file or drop it below. It transfers directly to the connected laptop.</p>
          <div className={`drop-zone ${dragging ? "drag-active" : ""} ${!connected || !!sendingFile ? "disabled" : ""}`} onDragOver={(e) => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={(e) => void onDrop(e)}>
            <div className="upload-symbol">↑</div>
            <strong>{sendingFile ? `Sending ${sendingFile}…` : connected ? "Drop files to send" : "Connect your laptops first"}</strong>
            <span>{connected ? "Files are sent directly between devices" : "File transfer activates after pairing"}</span>
            <button className="choose-file-button" onClick={() => fileInputRef.current?.click()} disabled={!connected || !!sendingFile}>Choose files</button>
            <input ref={fileInputRef} className="hidden-input" type="file" multiple onChange={(event) => { if (event.target.files) void handleSelectedFiles(event.target.files); }} />
            <small>MAX 25 MB PER FILE</small>
          </div>
          <div className="file-list-heading"><span>RECEIVED FILES</span><span>DOWNLOAD TO THIS DEVICE</span></div>
          <div className="file-list">
            {receivedFiles.length === 0 ? (
              <div className="empty-files"><span>⇩</span><p>No files received yet</p><small>Files from the other laptop will appear here.</small></div>
            ) : receivedFiles.map((file) => (
              <div className="file-row" key={file.id}>
                <div className="file-type-icon">{fileGlyph(file.name)}</div>
                <div className="file-info"><strong title={file.name}>{file.name}</strong><span>{formatBytes(file.size)} · {new Date(file.receivedAt).toLocaleTimeString()}</span></div>
                <button className="download-button" onClick={() => downloadFile(file)} title={`Download ${file.name}`} aria-label={`Download ${file.name}`}>↓</button>
              </div>
            ))}
          </div>
        </article>
      </section>

      <section className="notes-grid">
        <div className="note-card"><span className="note-icon">⌂</span><div><strong>Local storage only</strong><p>Your text draft is saved in this browser. It is not automatically available on another device until you connect them.</p></div></div>
        <div className="note-card"><span className="note-icon">↔</span><div><strong>Direct and encrypted</strong><p>After pairing, the browsers transfer data using WebRTC with encrypted data channels. Vercel does not relay your files.</p></div></div>
        <div className="note-card"><span className="note-icon">!</span><div><strong>Network limitation</strong><p>Some strict networks or VPNs block direct connections. This no-server version has no TURN relay fallback.</p></div></div>
      </section>

      <footer className="footer"><span>QUICKSHARE</span><span>HOSTED ON VERCEL · NO DATABASE · NO CLOUD FILE STORAGE</span></footer>
    </main>
  );
}
