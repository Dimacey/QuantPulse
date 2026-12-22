import { useRef, useState } from 'react';
import { FileDown, Printer, FileCode2, X, Loader2 } from 'lucide-react';
import { domToPng } from 'modern-screenshot';
import { jsPDF } from 'jspdf';
import { formatPrice, formatTimeUk, formatUsdt } from '../utils/clientApi';
import type { BacktestResult, PortfolioState, SignalAnalysis } from '../utils/types';

interface PrintPreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  portfolio: PortfolioState;
  signals: SignalAnalysis[];
  lastBacktest: BacktestResult | null;
}

export function PrintPreviewModal({
  isOpen,
  onClose,
  portfolio,
  signals,
  lastBacktest,
}: PrintPreviewModalProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  if (!isOpen) return null;

  const totalPnl = portfolio.closedTrades.reduce((s, t) => s + t.netPnlUsdt, 0);
  const wins = portfolio.closedTrades.filter((t) => t.netPnlUsdt > 0).length;
  const winRate =
    portfolio.closedTrades.length > 0
      ? ((wins / portfolio.closedTrades.length) * 100).toFixed(1)
      : '0.0';

  const handleDownloadPdf = async () => {
    if (!sheetRef.current) return;
    setExporting(true);
    setExportError(null);
    try {
      const dataUrl = await domToPng(sheetRef.current, {
        scale: 2,
        backgroundColor: '#ffffff',
      });
      const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageW = pdf.internal.pageSize.getWidth();
      const pageH = pdf.internal.pageSize.getHeight();
      const props = pdf.getImageProperties(dataUrl);
      const imgW = pageW - 16;
      const imgH = Math.min(pageH - 16, (props.height * imgW) / props.width);
      pdf.addImage(dataUrl, 'PNG', 8, 8, imgW, imgH);
      pdf.save(`quantpulse-report-${new Date().toISOString().slice(0, 10)}.pdf`);
    } catch {
      setExportError('Не вдалося сформувати PDF-файл. Спробуйте експорт у HTML або друк А4.');
    } finally {
      setExporting(false);
    }
  };

  const handleDownloadHtml = () => {
    if (!sheetRef.current) return;
    setExportError(null);
    try {
      const html = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><title>Звіт QuantPulse</title><style>body{font-family:system-ui,sans-serif;padding:24px;color:#0f172a;max-width:860px;margin:0 auto;}table{width:100%;border-collapse:collapse;margin-top:12px;}th,td{border:1px solid #cbd5e1;padding:6px 8px;font-size:12px;text-align:left;}th{background:#f1f5f9;}</style></head><body>${sheetRef.current.innerHTML}</body></html>`;
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `quantpulse-report-${new Date().toISOString().slice(0, 10)}.html`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setExportError('Не вдалося зберегти HTML-звіт.');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 sm:p-6 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="print-modal-title"
    >
      <div className="w-full max-w-4xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden my-auto">
        <div className="no-print flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-5 py-3.5">
          <h2 id="print-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Звіт А4 та експорт у PDF
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleDownloadPdf}
              disabled={exporting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
            >
              {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileDown className="h-3.5 w-3.5" />}
              Завантажити PDF
            </button>
            <button
              type="button"
              onClick={handleDownloadHtml}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <FileCode2 className="h-3.5 w-3.5" />
              HTML
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Printer className="h-3.5 w-3.5" />
              Друк А4
            </button>
            <button
              type="button"
              aria-label="Закрити попередній перегляд"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {exportError && (
          <div className="no-print border-b border-rose-500/30 bg-rose-500/10 px-5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
            {exportError}
          </div>
        )}

        <div className="max-h-[75vh] overflow-y-auto bg-slate-100 dark:bg-slate-950 p-4 sm:p-6">
          <div
            ref={sheetRef}
            className="mx-auto max-w-[794px] bg-white text-slate-900 p-8 shadow-sm border border-slate-200 space-y-6"
          >
            <div className="flex items-start justify-between border-b border-slate-200 pb-4">
              <div>
                <h1 className="text-xl font-bold text-slate-900">
                  QuantPulse Binance · Аналітичний звіт симулятора
                </h1>
                <p className="text-xs text-slate-500 mt-1">
                  Сформовано: {formatTimeUk(Date.now())} · Симуляція (Paper Trading)
                </p>
              </div>
              <div className="text-right font-mono text-xs text-slate-600 tabular-nums">
                <div>Початковий баланс: {portfolio.initialBalanceUsdt.toFixed(2)} USDT</div>
                <div>Поточний баланс: {portfolio.balanceUsdt.toFixed(2)} USDT</div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-4 text-sm">
              <div className="border border-slate-200 rounded-lg p-3">
                <div className="text-xs text-slate-500">Загальний чистий PnL</div>
                <div className="font-mono font-bold text-base mt-1">{formatUsdt(totalPnl)}</div>
              </div>
              <div className="border border-slate-200 rounded-lg p-3">
                <div className="text-xs text-slate-500">Успішність (Win Rate)</div>
                <div className="font-mono font-bold text-base mt-1">
                  {winRate}% ({portfolio.closedTrades.length} угод)
                </div>
              </div>
              <div className="border border-slate-200 rounded-lg p-3">
                <div className="text-xs text-slate-500">Відкриті позиції</div>
                <div className="font-mono font-bold text-base mt-1">{portfolio.positions.length}</div>
              </div>
            </div>

            {lastBacktest && (
              <div>
                <h3 className="text-sm font-semibold text-slate-900 mb-2">
                  Останній Walk-Forward бектест ({lastBacktest.symbol} · {lastBacktest.timeframe})
                </h3>
                <div className="grid grid-cols-4 gap-3 text-xs border border-slate-200 rounded-lg p-3 font-mono tabular-nums">
                  <div>Угод: {lastBacktest.totalTrades}</div>
                  <div>Win Rate: {lastBacktest.winRatePct}%</div>
                  <div>Profit Factor: {lastBacktest.profitFactor}</div>
                  <div>Макс. просадка: {lastBacktest.maxDrawdownPct}%</div>
                </div>
              </div>
            )}

            <div>
              <h3 className="text-sm font-semibold text-slate-900 mb-2">
                Активний скан пар ({signals.length})
              </h3>
              <table className="w-full text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-100 text-slate-700">
                    <th className="border border-slate-200 px-2 py-1.5 text-left">Пара</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-right">Ціна</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-left">Режим</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-right">Скор</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-left">Сигнал</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-right">R:R</th>
                  </tr>
                </thead>
                <tbody className="font-mono tabular-nums">
                  {signals.slice(0, 10).map((s) => (
                    <tr key={s.symbol}>
                      <td className="border border-slate-200 px-2 py-1 font-semibold">{s.symbol}</td>
                      <td className="border border-slate-200 px-2 py-1 text-right">{formatPrice(s.price)}</td>
                      <td className="border border-slate-200 px-2 py-1 font-sans">{s.regimeLabel}</td>
                      <td className="border border-slate-200 px-2 py-1 text-right">{s.confidenceScore}/100</td>
                      <td className="border border-slate-200 px-2 py-1">{s.direction}</td>
                      <td className="border border-slate-200 px-2 py-1 text-right">1:{s.riskRewardRatio}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {portfolio.closedTrades.length > 0 && (
              <div>
                <h3 className="text-sm font-semibold text-slate-900 mb-2">
                  Останні закриті угоди симулятора
                </h3>
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="bg-slate-100 text-slate-700">
                      <th className="border border-slate-200 px-2 py-1.5 text-left">Пара</th>
                      <th className="border border-slate-200 px-2 py-1.5 text-left">Напрямок</th>
                      <th className="border border-slate-200 px-2 py-1.5 text-right">Вхід</th>
                      <th className="border border-slate-200 px-2 py-1.5 text-right">Вихід</th>
                      <th className="border border-slate-200 px-2 py-1.5 text-right">Чистий PnL</th>
                    </tr>
                  </thead>
                  <tbody className="font-mono tabular-nums">
                    {portfolio.closedTrades.slice(0, 12).map((t) => (
                      <tr key={t.id}>
                        <td className="border border-slate-200 px-2 py-1">{t.symbol}</td>
                        <td className="border border-slate-200 px-2 py-1">
                          {t.direction} ({t.leverage}x)
                        </td>
                        <td className="border border-slate-200 px-2 py-1 text-right">{formatPrice(t.entryPrice)}</td>
                        <td className="border border-slate-200 px-2 py-1 text-right">{formatPrice(t.exitPrice)}</td>
                        <td className="border border-slate-200 px-2 py-1 text-right">{formatUsdt(t.netPnlUsdt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
