import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useToast } from '../contexts/ToastContext';
import { apiGet, apiPost, type ApiResponse } from '../utils/fetchInterceptor';
import type { FeishuLoginStatus } from '../types';

const TERMINAL_PHASES = new Set(['done', 'error', 'cancelled', 'timeout']);
const POLL_INTERVAL_MS = 1500;

interface FeishuLoginDialogProps {
  baseUrl: string;
  serverName: string;
  onClose: () => void;
  onSuccess: () => Promise<void>;
}

const FeishuLoginDialog: React.FC<FeishuLoginDialogProps> = ({
  baseUrl,
  serverName,
  onClose,
  onSuccess,
}) => {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<FeishuLoginStatus | null>(null);
  const [startError, setStartError] = useState('');
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  const finish = useCallback(
    async (phase: string, message?: string) => {
      if (phase === 'done') {
        showToast(t('credentials.feishuLogin.doneToast'), 'success');
        await onSuccess();
        setClosing(true);
        window.setTimeout(() => onClose(), 1200);
      } else if (phase !== 'cancelled') {
        // A manual cancel needs no error toast; the dialog already reports it.
        showToast(message || t('credentials.feishuLogin.failedToast'), 'error');
      }
    },
    [onClose, onSuccess, showToast, t],
  );

  // Kick off the server-side browser flow once on open.
  useEffect(() => {
    let active = true;
    void apiPost<ApiResponse<FeishuLoginStatus>>(
      `${baseUrl}/${encodeURIComponent(serverName)}/feishu-login/start`,
      {},
    ).catch((error: unknown) => {
      if (active)
        setStartError(
          error instanceof Error ? error.message : t('credentials.feishuLogin.failedToast'),
        );
    });
    return () => {
      active = false;
    };
  }, [baseUrl, serverName, t]);

  // Poll status until the flow reaches a terminal phase.
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let nullPolls = 0;
    const poll = async () => {
      try {
        const result = await apiGet<ApiResponse<FeishuLoginStatus | null>>(
          `${baseUrl}/${encodeURIComponent(serverName)}/feishu-login/status`,
        );
        if (!active) return;
        if (!result.success) throw new Error(result.message || t('credentials.failed'));
        const next = result.data;
        if (!next) {
          // No session on the server: it was restarted or expired.
          nullPolls += 1;
          if (nullPolls >= 4) {
            setStartError(t('credentials.feishuLogin.lost'));
            return;
          }
        } else {
          nullPolls = 0;
        }
        setStatus(next);
        if (next && TERMINAL_PHASES.has(next.phase)) {
          void finish(next.phase, next.error || next.message);
          return;
        }
      } catch {
        // Transient polling errors are retried on the next tick.
      }
      if (active) timer = window.setTimeout(poll, POLL_INTERVAL_MS);
    };
    timer = window.setTimeout(poll, 600);
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [baseUrl, serverName, finish, t]);

  // Closing mid-flow releases the server-side browser session.
  const handleClose = () => {
    const phase = status?.phase;
    if (phase && !TERMINAL_PHASES.has(phase)) {
      void apiPost<ApiResponse>(
        `${baseUrl}/${encodeURIComponent(serverName)}/feishu-login/cancel`,
        {},
      ).catch(() => {});
    }
    onClose();
  };

  const busy = Boolean(status && !TERMINAL_PHASES.has(status.phase)) && !startError;
  const showImage =
    Boolean(status?.qrImage) &&
    ['qr', 'confirming', 'error', 'timeout'].includes(status?.phase ?? '');

  return (
    <dialog
      ref={dialogRef}
      className="hub-card p-5 backdrop:bg-black/40"
      style={{ minWidth: 'min(92vw, 26rem)' }}
      onCancel={(event) => {
        event.preventDefault();
        handleClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current && !busy) handleClose();
      }}
      aria-label={t('credentials.feishuLogin.title')}
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-semibold">{t('credentials.feishuLogin.title')}</h2>
          <button
            type="button"
            className="hub-icon-btn"
            aria-label={t('credentials.feishuLogin.close')}
            title={t('credentials.feishuLogin.close')}
            onClick={handleClose}
          >
            ✕
          </button>
        </div>
        <p className="text-xs text-[var(--hub-ink-3)]">
          {t('credentials.feishuLogin.description')}
        </p>
        {startError ? (
          <div className="text-sm" style={{ color: 'var(--hub-err)' }} role="alert">
            {startError}
          </div>
        ) : (
          <>
            {showImage && (
              <div className="flex justify-center">
                <img
                  src={`data:image/png;base64,${status.qrImage}`}
                  alt={t('credentials.feishuLogin.qrAlt')}
                  className="max-h-72 rounded-lg hub-border"
                />
              </div>
            )}
            <div
              className="text-sm"
              style={
                status?.phase === 'done'
                  ? { color: 'var(--hub-ok, var(--hub-ink-1))' }
                  : status?.phase === 'error' || status?.phase === 'timeout'
                    ? { color: 'var(--hub-err)' }
                    : undefined
              }
              role={status?.phase === 'error' || status?.phase === 'timeout' ? 'alert' : undefined}
            >
              {status
                ? t(`credentials.feishuLogin.phase.${status.phase}`, {
                    defaultValue: status.message,
                  })
                : t('credentials.feishuLogin.phase.starting')}
            </div>
            {status?.phase === 'error' && status.message && (
              <p className="hub-mono text-xs break-all text-[var(--hub-ink-3)]">
                {status.message}
              </p>
            )}
            {status?.phase === 'done' && status.identity?.userName && (
              <p className="text-sm">
                {t('credentials.feishuLogin.identity', {
                  name: status.identity.userName,
                  code: status.identity.userCode ?? '',
                })}
              </p>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          {busy && (
            <button
              type="button"
              className="hub-btn"
              disabled={closing}
              onClick={handleClose}
            >
              {t('credentials.feishuLogin.cancel')}
            </button>
          )}
          {!busy && (
            <button type="button" className="hub-btn primary" onClick={handleClose}>
              {t('credentials.feishuLogin.close')}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
};

export default FeishuLoginDialog;
