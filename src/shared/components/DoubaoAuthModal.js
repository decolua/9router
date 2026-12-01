"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Button, Modal, SegmentedControl } from "@/shared/components";

const POLL_INTERVAL_MS = 1500;

const MODES = [
  { value: "qr", label: "扫码登录", icon: "qr_code_2" },
  { value: "cookie", label: "Cookie 导入", icon: "cookie" },
];

const EMPTY_QR = { sessionId: "", image: "", message: "", status: "" };

export default function DoubaoAuthModal({ isOpen, onSuccess, onClose }) {
  const [mode, setMode] = useState("qr");
  const [qr, setQr] = useState(EMPTY_QR);
  const [starting, setStarting] = useState(false);
  const [qrError, setQrError] = useState("");
  const [cookie, setCookie] = useState("");
  const [saving, setSaving] = useState(false);
  const [cookieError, setCookieError] = useState("");
  const timerRef = useRef(null);
  const sessionRef = useRef("");
  const generationRef = useRef(0);
  const onSuccessRef = useRef(onSuccess);

  useEffect(() => {
    onSuccessRef.current = onSuccess;
  }, [onSuccess]);

  const stopPolling = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const cancelSession = useCallback(() => {
    const sessionId = sessionRef.current;
    sessionRef.current = "";
    if (!sessionId) return;
    fetch(`/api/oauth/doubao/session?sessionId=${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
  }, []);

  // Invalidate all pending start/poll/save work and cancel the previous QR
  // before a refresh, mode switch, close, or success can install new state.
  const resetWork = useCallback(() => {
    generationRef.current += 1;
    stopPolling();
    cancelSession();
  }, [cancelSession, stopPolling]);

  const finish = useCallback((connection) => {
    resetWork();
    onSuccessRef.current(connection);
  }, [resetWork]);

  const pollSession = useCallback(async (sessionId, generation) => {
    const isCurrent = () => generationRef.current === generation && sessionRef.current === sessionId;
    try {
      const res = await fetch(`/api/oauth/doubao/poll?sessionId=${encodeURIComponent(sessionId)}`);
      const data = await res.json();
      if (!isCurrent()) return;
      if (!res.ok) {
        setQrError(data.error || "轮询扫码状态失败");
        stopPolling();
        return;
      }
      setQr((prev) => ({ ...prev, status: data.status || prev.status, message: data.message || prev.message }));
      if (data.status === "completed" && data.connection) {
        finish(data.connection);
        return;
      }
      if (data.status === "expired" || data.status === "error") {
        stopPolling();
        setQrError(data.message || "二维码已失效，请重新获取");
      }
    } catch (err) {
      if (!isCurrent()) return;
      setQrError(err.message || "轮询扫码状态失败");
    }
  }, [finish, stopPolling]);

  const startQr = useCallback(async () => {
    resetWork();
    const generation = generationRef.current;
    setStarting(true);
    setQrError("");
    setQr(EMPTY_QR);
    try {
      const res = await fetch("/api/oauth/doubao/start", { method: "POST" });
      const data = await res.json();
      if (generationRef.current !== generation) {
        // The store created this session before the client closed/refreshed.
        // Cancel it even though its response can no longer affect the UI.
        if (data?.sessionId) {
          fetch(`/api/oauth/doubao/session?sessionId=${encodeURIComponent(data.sessionId)}`, { method: "DELETE" }).catch(() => {});
        }
        return;
      }
      if (!res.ok || !data.sessionId) {
        setQrError(data.error || "无法获取二维码");
        return;
      }
      sessionRef.current = data.sessionId;
      setQr({
        sessionId: data.sessionId,
        image: data.image || "",
        message: data.message || "",
        status: data.status || "waiting_scan",
      });
      timerRef.current = setInterval(() => pollSession(data.sessionId, generation), POLL_INTERVAL_MS);
    } catch (err) {
      if (generationRef.current === generation) setQrError(err.message || "无法获取二维码");
    } finally {
      if (generationRef.current === generation) setStarting(false);
    }
  }, [pollSession, resetWork]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const startTimer = setTimeout(startQr, 0);
    return () => {
      clearTimeout(startTimer);
      resetWork();
    };
  }, [isOpen, resetWork, startQr]);

  const switchMode = (next) => {
    if (next === mode) return;
    setSaving(false);
    setMode(next);
    setQrError("");
    setCookieError("");
    if (next === "cookie") {
      resetWork();
      setStarting(false);
    } else {
      startQr();
    }
  };

  const submitCookie = async () => {
    if (!cookie.trim() || saving) return;
    const generation = generationRef.current;
    setSaving(true);
    setCookieError("");
    try {
      const res = await fetch("/api/oauth/doubao/cookie", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookie }),
      });
      const data = await res.json();
      if (generationRef.current !== generation) return;
      if (!res.ok) {
        setCookieError(data.error || "Cookie 导入失败");
        return;
      }
      if (data.connection) finish(data.connection);
    } catch (err) {
      if (generationRef.current === generation) setCookieError(err.message || "Cookie 导入失败");
    } finally {
      if (generationRef.current === generation) setSaving(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="豆包工作模式登录">
      <div className="flex flex-col gap-4">
        <SegmentedControl options={MODES} value={mode} onChange={switchMode} size="md" />

        {mode === "qr" ? (
          <div className="flex flex-col items-center gap-3">
            {qr.image ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={qr.image}
                alt="豆包登录二维码"
                className="w-48 h-48 rounded-lg border border-border bg-white p-2"
              />
            ) : (
              <div className="w-48 h-48 rounded-lg border border-dashed border-border flex items-center justify-center text-xs text-text-muted">
                {starting ? "正在获取二维码…" : "暂无二维码"}
              </div>
            )}
            <p className="text-sm text-text-muted">{qrError || qr.message || "请使用豆包 App 扫码登录"}</p>
            <Button variant="secondary" size="sm" icon="refresh" loading={starting} onClick={startQr}>
              重新获取二维码
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <label className="text-sm font-medium">Cookie</label>
            <textarea
              value={cookie}
              onChange={(e) => setCookie(e.target.value)}
              placeholder="粘贴 www.doubao.com 的 Cookie（必须包含 sessionid）"
              rows={5}
              autoComplete="off"
              spellCheck={false}
              className="px-3 py-2 text-sm font-mono border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
            />
            <p className="text-xs text-text-muted">
              Cookie 仅保存在本机连接中，不会返回给浏览器；最大 64 KiB。
            </p>
            {cookieError && <p className="text-xs text-red-500 break-words">{cookieError}</p>}
            <Button onClick={submitCookie} loading={saving} disabled={!cookie.trim() || saving} fullWidth size="sm">
              保存连接
            </Button>
          </div>
        )}

        <div className="flex gap-2 pt-1">
          <Button onClick={onClose} variant="ghost" fullWidth size="sm">取消</Button>
        </div>
      </div>
    </Modal>
  );
}

DoubaoAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onSuccess: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
};
