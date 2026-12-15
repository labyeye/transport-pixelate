import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";

export function Modal({ title, onClose, children, wide }) {
  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 bg-black/50 z-[60] flex items-center justify-center p-4 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          onEscapeKeyDown={onClose}
          onPointerDownOutside={onClose}
          className={`fixed left-1/2 top-1/2 z-[61] -translate-x-1/2 -translate-y-1/2 rounded-lg overflow-hidden border-2 border-black bg-white w-[calc(100%-2rem)] ${wide ? "max-w-2xl" : "max-w-md"} max-h-[90vh] flex flex-col focus:outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:zoom-in-95`}
        >
          <div className="flex items-center justify-between px-5 py-3 border-b-2 border-black bg-[#024BAB]">
            <DialogPrimitive.Title className="font-bold text-white">
              {title}
            </DialogPrimitive.Title>
            <DialogPrimitive.Close
              onClick={onClose}
              aria-label="Close"
              className="text-white"
            >
              <X className="w-4 h-4" />
            </DialogPrimitive.Close>
          </div>
          <div className="p-5 overflow-auto">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
export function ConfirmationDialog({
  title,
  message,
  confirmLabel,
  danger,
  busy,
  onConfirm,
  onClose,
}) {
  return (
    <Modal title={title} onClose={onClose}>
      <p className="text-sm text-black mb-5">{message}</p>
      <div className="flex justify-end gap-2">
        <button
          onClick={onClose}
          className="border-2 border-black bg-white px-4 py-2 text-sm font-bold"
        >
          Cancel
        </button>
        <button
          disabled={busy}
          onClick={onConfirm}
          className={`border-2 border-black px-4 py-2 text-sm font-bold text-white disabled:opacity-50 ${danger ? "bg-[#EF4444]" : "bg-[#024BAB]"}`}
        >
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
