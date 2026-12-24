// 非破坏局部裁切弹窗：原图保持一像素不变，新裁切图落 .cranefilm/cache/crops/<sha256>.png。
import { useEffect, useRef, useState } from "react";
import { Crop } from "lucide-react";
import { FocusTrapDialog } from "../focus-trap-dialog.js";
import { mediaFileUrl } from "../../lib/media-files.js";
import { referencesClient, type ReferenceViewItem } from "../../lib/references-client.js";

export function CropDialog({
  item,
  projectRoot,
  onClose,
  onCropped,
}: {
  item: ReferenceViewItem;
  projectRoot?: string | null;
  onClose: () => void;
  onCropped: (updated: ReferenceViewItem, crop?: { id: string; relativePath: string; sha256: string }) => void;
}) {
  const safeItemWidth = Number.isFinite(item.width) && item.width > 0 ? Math.floor(item.width) : 1;
  const safeItemHeight = Number.isFinite(item.height) && item.height > 0 ? Math.floor(item.height) : 1;
  const [xInput, setXInput] = useState("0");
  const [yInput, setYInput] = useState("0");
  const [widthInput, setWidthInput] = useState(String(Math.max(1, Math.floor(safeItemWidth / 2))));
  const [heightInput, setHeightInput] = useState(String(Math.max(1, Math.floor(safeItemHeight / 2))));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitLockRef = useRef(false);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const itemIdRef = useRef(item.id);
  itemIdRef.current = item.id;
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestSeqRef.current += 1;
    submitLockRef.current = false;
    setBusy(false);
    setError(null);
    setXInput("0");
    setYInput("0");
    setWidthInput(String(Math.max(1, Math.floor(safeItemWidth / 2))));
    setHeightInput(String(Math.max(1, Math.floor(safeItemHeight / 2))));
  }, [item.id, safeItemWidth, safeItemHeight]);

  const parseFiniteInt = (raw: string, fallback: number, minVal: number, maxVal: number): number => {
    const trimmed = raw.trim();
    if (!trimmed) return Math.max(minVal, Math.min(maxVal, fallback));
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return Math.max(minVal, Math.min(maxVal, fallback));
    return Math.max(minVal, Math.min(maxVal, Math.round(parsed)));
  };

  const imgSrc = mediaFileUrl(item.relativePath, projectRoot);

  const dataUrlToBlob = (dataUrl: string): Blob | null => {
    const commaIdx = dataUrl.indexOf(",");
    if (commaIdx < 0) return null;
    const header = dataUrl.slice(0, commaIdx);
    const body = dataUrl.slice(commaIdx + 1);
    const mimeMatch = header.match(/^data:([^;]+)/iu);
    const mime = mimeMatch?.[1] ?? item.mime ?? "image/jpeg";
    if (!/;base64$/iu.test(header)) {
      return new Blob([decodeURIComponent(body)], { type: mime });
    }
    const binary = atob(body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  };

  const extractCroppedPngBase64 = async (
    sx: number,
    sy: number,
    sw: number,
    sh: number,
  ): Promise<string | undefined> => {
    const { dataUrl: sourceDataUrl } = await referencesClient.readDataUrl(item.id);
    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return undefined;

    let drewWithBitmap = false;
    if (typeof createImageBitmap === "function") {
      try {
        const blob = dataUrlToBlob(sourceDataUrl);
        if (blob !== null) {
          const bitmap = await createImageBitmap(blob, { imageOrientation: "none" });
          try {
            ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
            drewWithBitmap = true;
          } finally {
            if (typeof bitmap.close === "function") bitmap.close();
          }
        }
      } catch {
        drewWithBitmap = false;
      }
    }

    if (!drewWithBitmap) {
      const cleanImg = new Image();
      const loaded = await new Promise<boolean>((resolve) => {
        const onLoad = () => {
          cleanup();
          resolve(true);
        };
        const onError = () => {
          cleanup();
          resolve(false);
        };
        const cleanup = () => {
          cleanImg.removeEventListener("load", onLoad);
          cleanImg.removeEventListener("error", onError);
        };
        cleanImg.addEventListener("load", onLoad);
        cleanImg.addEventListener("error", onError);
        cleanImg.src = sourceDataUrl;
        if (cleanImg.complete && cleanImg.naturalWidth > 0) {
          cleanup();
          resolve(true);
        }
      });
      if (!loaded) return undefined;
      ctx.drawImage(cleanImg, sx, sy, sw, sh, 0, 0, sw, sh);
    }

    const dataUrl = canvas.toDataURL("image/png");
    const commaIdx = dataUrl.indexOf(",");
    return commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  };

  const applyCrop = async (): Promise<void> => {
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    const seq = ++requestSeqRef.current;
    const targetItemId = item.id;
    setBusy(true);
    setError(null);
    try {
      const sx = parseFiniteInt(xInput, 0, 0, Math.max(0, safeItemWidth - 1));
      const sy = parseFiniteInt(yInput, 0, 0, Math.max(0, safeItemHeight - 1));
      const sw = parseFiniteInt(widthInput, 1, 1, Math.max(1, safeItemWidth - sx));
      const sh = parseFiniteInt(heightInput, 1, 1, Math.max(1, safeItemHeight - sy));
      const isPng = item.mime.toLowerCase() === "image/png";
      const croppedPngBase64 = isPng ? undefined : await extractCroppedPngBase64(sx, sy, sw, sh);
      if (!mountedRef.current || seq !== requestSeqRef.current || itemIdRef.current !== targetItemId) {
        return;
      }
      if (!isPng && !croppedPngBase64) {
        throw new Error("图片未加载完成，无法裁切");
      }
      const res = await referencesClient.crop(targetItemId, { x: sx, y: sy, width: sw, height: sh }, croppedPngBase64);
      if (!mountedRef.current || seq !== requestSeqRef.current || itemIdRef.current !== targetItemId) {
        return;
      }
      onCropped(res.item, res.crop);
      onClose();
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== requestSeqRef.current || itemIdRef.current !== targetItemId) {
        return;
      }
      setError(err instanceof Error ? err.message : "裁切失败");
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        submitLockRef.current = false;
        setBusy(false);
      }
    }
  };

  const parsedX = parseFiniteInt(xInput, 0, 0, Math.max(0, safeItemWidth - 1));
  const parsedY = parseFiniteInt(yInput, 0, 0, Math.max(0, safeItemHeight - 1));
  const maxCropWidth = Math.max(1, safeItemWidth - parsedX);
  const maxCropHeight = Math.max(1, safeItemHeight - parsedY);

  return (
    <FocusTrapDialog
      label="裁切参考图"
      testId="reference-crop-dialog"
      onClose={() => {
        if (!busy) onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4 pt-11"
    >
      <div className="wb-dialog max-h-[85dvh] w-full max-w-lg overflow-y-auto p-4 text-[var(--wb-ink)]">
        <header className="mb-3 flex items-center justify-between gap-2 border-b border-[var(--wb-hairline)] pb-2">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Crop className="h-4 w-4" aria-hidden />
            <span>裁切参考图</span>
          </div>
          <span className="text-xs text-[var(--wb-ink-2)]">
            {`${item.width} × ${item.height}`}
          </span>
        </header>

        {imgSrc ? (
          <div className="mb-3 flex max-h-48 items-center justify-center overflow-hidden rounded bg-[var(--wb-stage)] p-2">
            <img
              ref={imgRef}
              src={imgSrc}
              alt={item.fileName}
              className="max-h-44 object-contain"
              style={{ imageOrientation: "none" }}
            />
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-2 text-xs">
          <label className="flex flex-col gap-1">
            <span>X</span>
            <input
              type="number"
              min={0}
              max={Math.max(0, safeItemWidth - 1)}
              value={xInput}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw === "" || Number.isFinite(Number(raw))) {
                  setXInput(raw);
                }
              }}
              onBlur={() => {
                const nextX = parseFiniteInt(xInput, 0, 0, Math.max(0, safeItemWidth - 1));
                setXInput(String(nextX));
                const nextMaxW = Math.max(1, safeItemWidth - nextX);
                setWidthInput((prev) => String(parseFiniteInt(prev, 1, 1, nextMaxW)));
              }}
              className="field-input"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span>Y</span>
            <input
              type="number"
              min={0}
              max={Math.max(0, safeItemHeight - 1)}
              value={yInput}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw === "" || Number.isFinite(Number(raw))) {
                  setYInput(raw);
                }
              }}
              onBlur={() => {
                const nextY = parseFiniteInt(yInput, 0, 0, Math.max(0, safeItemHeight - 1));
                setYInput(String(nextY));
                const nextMaxH = Math.max(1, safeItemHeight - nextY);
                setHeightInput((prev) => String(parseFiniteInt(prev, 1, 1, nextMaxH)));
              }}
              className="field-input"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span>宽度</span>
            <input
              type="number"
              min={1}
              max={maxCropWidth}
              value={widthInput}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw === "" || Number.isFinite(Number(raw))) {
                  setWidthInput(raw);
                }
              }}
              onBlur={() => setWidthInput(String(parseFiniteInt(widthInput, 1, 1, maxCropWidth)))}
              className="field-input"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span>高度</span>
            <input
              type="number"
              min={1}
              max={maxCropHeight}
              value={heightInput}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw === "" || Number.isFinite(Number(raw))) {
                  setHeightInput(raw);
                }
              }}
              onBlur={() => setHeightInput(String(parseFiniteInt(heightInput, 1, 1, maxCropHeight)))}
              className="field-input"
            />
          </label>
        </div>

        {error ? (
          <p role="alert" className="mt-3 rounded border border-[var(--wb-error)] bg-[var(--wb-error-bg)] px-2.5 py-1.5 text-xs text-[var(--wb-on-error-container)]">
            {error}
          </p>
        ) : null}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="btn btn-sm btn-soft"
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void applyCrop()}
            className="btn btn-sm btn-primary"
          >
            <Crop className="h-3.5 w-3.5" aria-hidden />
            <span>{busy ? "裁切中…" : "裁切"}</span>
          </button>
        </div>
      </div>
    </FocusTrapDialog>
  );
}
