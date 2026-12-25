import { Keyboard, X } from 'lucide-react';

export interface ShortcutModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: Array<{ keys: string[]; description: string }> = [
  { keys: ['Drag'], description: 'Pan slide' },
  { keys: ['Scroll'], description: 'Zoom centered on cursor' },
  { keys: ['Shift', 'Drag'], description: 'Rotate slide freely' },
  { keys: ['Double-Click'], description: 'Zoom in (or finish measurement)' },
  { keys: ['V'], description: 'Pan tool' },
  { keys: ['D'], description: 'Distance ruler tool (click vertices, double-click/Enter to finish)' },
  { keys: ['A'], description: 'Area polygon tool (click vertices, double-click/Enter to close)' },
  { keys: ['P'], description: 'Spatial cell/spot inspect tool (when spatial overlays available)' },
  { keys: ['+', '-'], description: 'Zoom in / zoom out' },
  { keys: ['0', 'F'], description: 'Fit slide to viewport' },
  { keys: ['1'], description: 'Zoom to 1:1 native resolution' },
  { keys: ['R'], description: 'Reset rotation to 0°' },
  { keys: ['M'], description: 'Toggle minimap visibility' },
  { keys: ['I'], description: 'Toggle inspector panel' },
  { keys: ['[', ']'], description: 'Previous / next Z-stack focal plane' },
  { keys: ['Esc'], description: 'Cancel active measurement or close dialog' },
  { keys: ['?'], description: 'Toggle keyboard shortcuts help' },
];

export function ShortcutModal({ open, onClose }: ShortcutModalProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#070A0F]/80 p-4 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
    >
      <div
        className="w-full max-w-md rounded-xl border border-[#2B374D] bg-[#121722] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[#1E2636] px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Keyboard className="h-4 w-4 text-cyan-400" />
            Keyboard &amp; Mouse Shortcuts
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close shortcuts dialog"
            className="rounded-md p-1 text-slate-400 transition hover:bg-white/5 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <ul className="divide-y divide-[#1E2636]/70 px-4 py-2">
          {SHORTCUTS.map((item) => (
            <li key={item.description} className="flex items-center justify-between gap-4 py-2">
              <span className="text-xs text-slate-300">{item.description}</span>
              <span className="flex shrink-0 items-center gap-1">
                {item.keys.map((k) => (
                  <kbd
                    key={k}
                    className="rounded border border-[#2B374D] bg-[#0B0E14] px-1.5 py-0.5 font-mono text-[10px] font-medium text-cyan-200"
                  >
                    {k}
                  </kbd>
                ))}
              </span>
            </li>
          ))}
        </ul>

        <div className="border-t border-[#1E2636] px-4 py-2.5 text-right">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-[#2B374D] bg-[#1E2636] px-3 py-1 text-xs font-medium text-slate-100 transition hover:bg-[#2B374D]"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
