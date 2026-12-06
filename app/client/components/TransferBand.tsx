import { TransferProgress } from '../../shared/types';
import {
  progressBytesLabel,
  progressCostLabel,
  progressEtaLabel,
  progressPipelineLabel,
  progressRateLabel,
  progressStageLabel,
  progressVisible,
} from '../utils/format';

interface Props {
  progress: TransferProgress | undefined;
  onCancel: () => void;
}

/**
 * The live transfer band (v2.0.0) — the preview's twin of the native Windows band.
 *
 * It exists because a transfer used to be a modal gap: the request went away, the UI showed nothing,
 * and the only feedback was a toast written when it finished. Over Bluetooth a large file is minutes
 * long, so "nothing happened and then it was done" is not an answer — and without a byte count on
 * screen there is nothing to cancel either.
 *
 * Every number here is one the engine measured: the byte count is what the far end *confirmed*, the
 * rate is that count over this transfer's own clock, and the ETA is the remainder divided by that
 * rate. When the total is genuinely unknown — a folder whose children have not all been walked — the
 * bar is indeterminate and the percentage is left out entirely, because a plausible-looking
 * percentage built on a guessed denominator is worse than no percentage.
 */
export default function TransferBand({ progress, onCancel }: Props) {
  if (!progressVisible(progress)) return null;
  const tp = progress as TransferProgress;

  const known = tp.totalBytes > 0;
  const pct = known ? Math.max(0, Math.min(100, tp.percent ?? 0)) : 0;
  const cancelling = tp.cancelRequested;
  const stage = progressStageLabel(tp);
  const rate = progressRateLabel(tp);
  const eta = progressEtaLabel(tp);
  const cost = progressCostLabel(tp);
  const pipeline = progressPipelineLabel(tp);
  // A note is what the engine has to say for itself ("the link dropped at 41 MB — the far end kept
  // it, continuing from there"), so it outranks the plain stage name when there is one.
  const detail = tp.note || stage;

  return (
    <div
      className="border-t border-slate-800 bg-slate-900/95 px-4 py-2 lg:px-6"
      role="status"
      aria-live="polite"
      data-testid="transfer-band"
    >
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2 truncate text-[13px] text-slate-100">
            <span className="font-semibold truncate">{tp.label || 'Transfer'}</span>
            <span className="truncate text-slate-400">{detail}</span>
            {tp.transport ? (
              <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-cyan-300">
                {tp.transport}
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
            <span className={cancelling ? 'text-amber-300' : 'text-emerald-300'}>
              {progressBytesLabel(tp)}
            </span>
            {known ? <span>{pct.toFixed(0)}%</span> : <span>total not known yet</span>}
            {rate ? <span>{rate}</span> : null}
            {eta ? <span>{eta}</span> : null}
            {cost ? <span className="text-amber-300/90">{cost}</span> : null}
            {pipeline ? <span className="text-slate-500">{pipeline}</span> : null}
          </div>
        </div>

        <button
          type="button"
          onClick={onCancel}
          disabled={cancelling}
          title={
            cancelling
              ? 'Already stopping after the chunk in flight'
              : 'Stop after the current chunk. What the far end confirmed is kept, so this transfer resumes instead of restarting.'
          }
          className={`shrink-0 rounded-md border px-3 py-1 text-xs font-medium transition ${
            cancelling
              ? 'cursor-default border-slate-700 bg-slate-800 text-slate-500'
              : 'border-amber-500/60 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
          }`}
        >
          {cancelling ? 'Cancelling…' : 'Cancel'}
        </button>
      </div>

      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
        {known ? (
          <div
            className={`h-full rounded-full transition-[width] duration-200 ${
              cancelling ? 'bg-amber-400' : 'bg-emerald-400'
            }`}
            style={{ width: `${pct}%` }}
          />
        ) : (
          // Unknown total: no invented bar. A travelling highlight says "working, size not known".
          <div className="h-full w-1/4 animate-pulse rounded-full bg-emerald-500/70" />
        )}
      </div>
    </div>
  );
}
