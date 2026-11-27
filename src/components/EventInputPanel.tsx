"use client";

import Image from "next/image";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Area,
  AreaChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type {
  ApiError,
  DistanceUnit,
  ElevationUnit,
  EventFormat,
  ImportEventJsonRequest,
  ImportEventResponse,
  TargetEventProfile,
} from "@/lib/types";
import {
  type DisplayUnitSystem,
  distanceToUnit,
  elevationToUnit,
  formatDistance,
  formatElevation,
  isSafeHttpUrl,
} from "./formatUtils";

type InputTab = "upload" | "paste" | "url" | "image";

const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);
const SUPPORTED_IMAGE_EXTENSION_RE = /\.(png|jpe?g|webp|gif)$/i;

function isSupportedImageFile(file: File): boolean {
  const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime) {
    return SUPPORTED_IMAGE_MIME_TYPES.has(mime);
  }
  return SUPPORTED_IMAGE_EXTENSION_RE.test(file.name);
}

function extractClipboardFiles(data: DataTransfer | null): File[] {
  if (!data) {
    return [];
  }
  const files: File[] = [];
  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) {
          files.push(file);
        }
      }
    }
  }
  if (files.length === 0 && data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i++) {
      const file = data.files[i];
      if (file) {
        files.push(file);
      }
    }
  }
  return files;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === "undefined") {
    return false;
  }
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === "TEXTAREA") {
    return true;
  }
  if (tag === "INPUT") {
    const type = (target as HTMLInputElement).type.toLowerCase();
    return type !== "file" && type !== "button" && type !== "submit";
  }
  return target.isContentEditable;
}

export interface EventInputPanelProps {
  targetEvent: TargetEventProfile | null;
  unit: DisplayUnitSystem;
  onEventImported: (event: TargetEventProfile) => void;
  onClearEvent?: () => void;
  onLoadingChange?: (loading: boolean) => void;
  initialTab?: InputTab;
}

interface PreviewDatum {
  dist: number;
  ele: number;
}

interface PreviewTooltipProps {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: PreviewDatum }>;
  unit: DisplayUnitSystem;
}

function EventPreviewTooltip({ active, payload, unit }: PreviewTooltipProps) {
  if (!active || !payload || payload.length === 0) {
    return null;
  }
  const datum = payload[0]?.payload;
  if (!datum) {
    return null;
  }
  const eleSuffix = unit === "km" ? "m" : "ft";
  return (
    <div className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs shadow-sm">
      <div className="font-medium text-slate-800">
        {datum.dist.toFixed(2)} {unit}
      </div>
      <div className="text-slate-600">
        {Math.round(datum.ele)} {eleSuffix}
      </div>
    </div>
  );
}

function parseApiError(payload: unknown, fallbackMessage: string): ApiError {
  if (
    payload &&
    typeof payload === "object" &&
    "error" in payload &&
    payload.error &&
    typeof payload.error === "object"
  ) {
    const err = payload.error as Record<string, unknown>;
    return {
      code: typeof err.code === "string" ? err.code : "IMPORT_ERROR",
      message:
        typeof err.message === "string" ? err.message : fallbackMessage,
      fallbackHint:
        typeof err.fallbackHint === "string" ? err.fallbackHint : undefined,
    };
  }
  return {
    code: "IMPORT_ERROR",
    message: fallbackMessage,
  };
}

const URL_PASTE_FALLBACK_CODES = new Set([
  "HTTP_ERROR",
  "UNREACHABLE",
  "NO_ROUTE_DATA_FOUND",
  "UNSUPPORTED_CONTENT_TYPE",
]);

export default function EventInputPanel({
  targetEvent,
  unit,
  onEventImported,
  onClearEvent,
  onLoadingChange,
  initialTab = "upload",
}: EventInputPanelProps) {
  const [activeTab, setActiveTab] = useState<InputTab>(initialTab);
  const [pasteContent, setPasteContent] = useState("");
  const [pasteFormat, setPasteFormat] = useState<EventFormat | "html">("auto");
  const [pasteSourceUrl, setPasteSourceUrl] = useState("");
  const [uploadCsvDistanceUnit, setUploadCsvDistanceUnit] = useState<
    DistanceUnit | ""
  >("");
  const [uploadCsvElevationUnit, setUploadCsvElevationUnit] = useState<
    ElevationUnit | ""
  >("");
  const [pasteCsvDistanceUnit, setPasteCsvDistanceUnit] = useState<
    DistanceUnit | ""
  >("");
  const [pasteCsvElevationUnit, setPasteCsvElevationUnit] = useState<
    ElevationUnit | ""
  >("");
  const [urlInput, setUrlInput] = useState("");
  const [imageEventName, setImageEventName] = useState("");
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [selectedImageName, setSelectedImageName] = useState<string | null>(
    null
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [uploadedFilename, setUploadedFilename] = useState<string | null>(null);
  const importRequestIdRef = useRef(0);
  const pasteZoneRef = useRef<HTMLDivElement | null>(null);
  const isLoadingRef = useRef(false);
  const imageEventNameRef = useRef("");
  const importImageFnRef = useRef<(file: File) => Promise<void>>(async () => {});

  function setLoadingState(loading: boolean): void {
    isLoadingRef.current = loading;
    setIsLoading(loading);
    onLoadingChange?.(loading);
  }

  useEffect(() => {
    return () => {
      if (imagePreviewUrl) {
        URL.revokeObjectURL(imagePreviewUrl);
      }
    };
  }, [imagePreviewUrl]);

  useEffect(() => {
    imageEventNameRef.current = imageEventName;
  }, [imageEventName]);

  const previewData: PreviewDatum[] = useMemo(() => {
    if (!targetEvent) {
      return [];
    }
    return targetEvent.profile.map((sample) => ({
      dist: Number(distanceToUnit(sample.distMeters, unit).toFixed(2)),
      ele: Math.round(elevationToUnit(sample.eleMeters, unit)),
    }));
  }, [targetEvent, unit]);

  async function handleFileChange(
    event: React.ChangeEvent<HTMLInputElement>
  ): Promise<void> {
    const inputEl = event.currentTarget;
    const file = inputEl.files?.[0];
    if (!file) {
      return;
    }

    const reqId = ++importRequestIdRef.current;
    setUploadedFilename(file.name);
    setError(null);
    setLoadingState(true);

    try {
      const formData = new FormData();
      formData.append("file", file);
      if (uploadCsvDistanceUnit) {
        formData.append("distanceUnit", uploadCsvDistanceUnit);
      }
      if (uploadCsvElevationUnit) {
        formData.append("elevationUnit", uploadCsvElevationUnit);
      }

      const response = await fetch("/api/import-event", {
        method: "POST",
        body: formData,
      });

      const data: unknown = await response.json().catch(() => null);
      if (reqId !== importRequestIdRef.current) {
        return;
      }
      if (!response.ok) {
        setError(
          parseApiError(data, `Failed to import file (HTTP ${response.status}).`)
        );
        return;
      }

      const imported = (data as ImportEventResponse | null)?.event;
      if (!imported) {
        setError({
          code: "INVALID_RESPONSE",
          message: "Server returned an unexpected response while importing file.",
        });
        return;
      }

      onEventImported(imported);
    } catch {
      if (reqId !== importRequestIdRef.current) {
        return;
      }
      setError({
        code: "NETWORK_ERROR",
        message: "Network error while uploading the route file.",
      });
    } finally {
      if (reqId === importRequestIdRef.current) {
        setLoadingState(false);
      }
      inputEl.value = "";
    }
  }

  async function handlePasteSubmit(
    event: React.FormEvent<HTMLFormElement>
  ): Promise<void> {
    event.preventDefault();
    if (!pasteContent.trim()) {
      setError({
        code: "EMPTY_INPUT",
        message: "Please paste GPX, TCX, CSV, or HTML content before parsing.",
      });
      return;
    }

    const reqId = ++importRequestIdRef.current;
    setError(null);
    setLoadingState(true);

    try {
      const trimmedSourceUrl = pasteSourceUrl.trim();
      const body: ImportEventJsonRequest =
        pasteFormat === "html"
          ? {
              mode: "html",
              content: pasteContent,
              ...(trimmedSourceUrl ? { url: trimmedSourceUrl } : {}),
            }
          : {
              mode: "text",
              content: pasteContent,
              format: pasteFormat,
              ...(trimmedSourceUrl && pasteFormat === "auto"
                ? { url: trimmedSourceUrl }
                : {}),
              ...(pasteCsvDistanceUnit
                ? { distanceUnit: pasteCsvDistanceUnit }
                : {}),
              ...(pasteCsvElevationUnit
                ? { elevationUnit: pasteCsvElevationUnit }
                : {}),
            };

      const response = await fetch("/api/import-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      const data: unknown = await response.json().catch(() => null);
      if (reqId !== importRequestIdRef.current) {
        return;
      }
      if (!response.ok) {
        setError(
          parseApiError(
            data,
            `Failed to parse event data (HTTP ${response.status}).`
          )
        );
        return;
      }

      const imported = (data as ImportEventResponse | null)?.event;
      if (!imported) {
        setError({
          code: "INVALID_RESPONSE",
          message: "Server returned an unexpected response while parsing data.",
        });
        return;
      }

      onEventImported(imported);
    } catch {
      if (reqId !== importRequestIdRef.current) {
        return;
      }
      setError({
        code: "NETWORK_ERROR",
        message: "Network error while parsing event data.",
      });
    } finally {
      if (reqId === importRequestIdRef.current) {
        setLoadingState(false);
      }
    }
  }

  async function handleUrlSubmit(
    event: React.FormEvent<HTMLFormElement>
  ): Promise<void> {
    event.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) {
      setError({
        code: "EMPTY_INPUT",
        message: "Please enter an event webpage URL.",
      });
      return;
    }

    const reqId = ++importRequestIdRef.current;
    setError(null);
    setLoadingState(true);

    try {
      const body: ImportEventJsonRequest = {
        mode: "url",
        url: trimmed,
      };

      const response = await fetch("/api/import-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      const data: unknown = await response.json().catch(() => null);
      if (reqId !== importRequestIdRef.current) {
        return;
      }
      if (!response.ok) {
        setError(
          parseApiError(
            data,
            `Failed to import event URL (HTTP ${response.status}).`
          )
        );
        return;
      }

      const imported = (data as ImportEventResponse | null)?.event;
      if (!imported) {
        setError({
          code: "INVALID_RESPONSE",
          message: "Server returned an unexpected response while importing URL.",
        });
        return;
      }

      onEventImported(imported);
    } catch {
      if (reqId !== importRequestIdRef.current) {
        return;
      }
      setError({
        code: "NETWORK_ERROR",
        message: "Network error while importing the event webpage.",
      });
    } finally {
      if (reqId === importRequestIdRef.current) {
        setLoadingState(false);
      }
    }
  }

  async function handleImageImport(file: File): Promise<void> {
    if (file.size === 0) {
      setError({
        code: "EMPTY_INPUT",
        message: "Selected or pasted image file is empty.",
      });
      return;
    }

    if (file.size > MAX_IMAGE_FILE_BYTES) {
      setError({
        code: "FILE_TOO_LARGE",
        message: "Image exceeds the 10 MB size limit.",
      });
      return;
    }

    if (!isSupportedImageFile(file)) {
      setError({
        code: "UNSUPPORTED_FORMAT",
        message:
          "Unsupported file type. Please upload or paste a PNG, JPEG, WebP, or GIF elevation chart image.",
        fallbackHint:
          "For GPX, TCX, or CSV route files, use the Upload File tab.",
      });
      return;
    }

    const reqId = ++importRequestIdRef.current;
    const displayFileName = file.name || "pasted-elevation-chart.png";
    setSelectedImageName(displayFileName);
    setImagePreviewUrl(URL.createObjectURL(file));
    setError(null);
    setLoadingState(true);

    try {
      const formData = new FormData();
      formData.append("mode", "image");
      formData.append("file", file, displayFileName);
      const trimmedName = imageEventNameRef.current.trim();
      if (trimmedName) {
        formData.append("name", trimmedName);
      }

      const response = await fetch("/api/import-event", {
        method: "POST",
        body: formData,
      });

      const data: unknown = await response.json().catch(() => null);
      if (reqId !== importRequestIdRef.current) {
        return;
      }
      if (!response.ok) {
        setError(
          parseApiError(
            data,
            `Failed to analyze elevation image (HTTP ${response.status}).`
          )
        );
        return;
      }

      const imported = (data as ImportEventResponse | null)?.event;
      if (!imported) {
        setError({
          code: "INVALID_RESPONSE",
          message:
            "Server returned an unexpected response while analyzing the elevation image.",
        });
        return;
      }

      onEventImported(imported);
    } catch {
      if (reqId !== importRequestIdRef.current) {
        return;
      }
      setError({
        code: "NETWORK_ERROR",
        message: "Network error while analyzing the elevation chart image.",
      });
    } finally {
      if (reqId === importRequestIdRef.current) {
        setLoadingState(false);
      }
    }
  }

  useEffect(() => {
    importImageFnRef.current = handleImageImport;
  });

  useEffect(() => {
    function handleDocumentPaste(event: ClipboardEvent): void {
      if (isLoadingRef.current) {
        return;
      }
      if (
        pasteZoneRef.current &&
        event.target instanceof Node &&
        pasteZoneRef.current.contains(event.target)
      ) {
        return;
      }

      const files = extractClipboardFiles(event.clipboardData);
      if (files.length === 0) {
        return;
      }

      const imageFile = files.find(isSupportedImageFile);
      if (imageFile) {
        event.preventDefault();
        setActiveTab("image");
        void importImageFnRef.current(imageFile);
        return;
      }

      if (!isEditableTarget(event.target)) {
        event.preventDefault();
        setActiveTab("image");
        void importImageFnRef.current(files[0]);
      }
    }

    document.addEventListener("paste", handleDocumentPaste);
    return () => {
      document.removeEventListener("paste", handleDocumentPaste);
    };
  }, []);

  async function handleImageFileChange(
    event: React.ChangeEvent<HTMLInputElement>
  ): Promise<void> {
    const inputEl = event.currentTarget;
    const file = inputEl.files?.[0];
    if (!file) {
      return;
    }
    try {
      await handleImageImport(file);
    } finally {
      inputEl.value = "";
    }
  }

  function handlePasteZonePaste(
    event: React.ClipboardEvent<HTMLDivElement>
  ): void {
    event.preventDefault();
    event.stopPropagation();
    if (isLoadingRef.current) {
      return;
    }

    const files = extractClipboardFiles(event.clipboardData);
    if (files.length === 0) {
      setError({
        code: "EMPTY_INPUT",
        message:
          "Clipboard does not contain an image. Copy an elevation chart screenshot and paste again, or select an image file.",
      });
      return;
    }

    const imageFile = files.find(isSupportedImageFile) ?? files[0];
    void handleImageImport(imageFile);
  }

  function handleImageDrop(event: React.DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    event.stopPropagation();
    if (isLoadingRef.current) {
      return;
    }

    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) {
      return;
    }
    const imageFile = files.find(isSupportedImageFile) ?? files[0];
    void handleImageImport(imageFile);
  }

  async function handleClipboardReadClick(): Promise<void> {
    if (isLoadingRef.current) {
      return;
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.clipboard ||
      typeof navigator.clipboard.read !== "function"
    ) {
      setError({
        code: "UNSUPPORTED_FORMAT",
        message:
          "Direct clipboard read is unavailable in this browser. Focus the paste box and press Ctrl+V / Cmd+V instead.",
      });
      return;
    }

    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imageType = item.types.find((t) =>
          SUPPORTED_IMAGE_MIME_TYPES.has(t.split(";")[0]?.trim().toLowerCase())
        );
        if (imageType) {
          const blob = await item.getType(imageType);
          const cleanMime =
            imageType.split(";")[0]?.trim().toLowerCase() || "image/png";
          const subtype = cleanMime.split("/")[1] || "png";
          const ext = subtype === "jpeg" ? "jpg" : subtype;
          const file = new File([blob], `clipboard-chart.${ext}`, {
            type: cleanMime,
          });
          await handleImageImport(file);
          return;
        }
      }
      setError({
        code: "EMPTY_INPUT",
        message:
          "No supported image found on clipboard. Copy an elevation chart screenshot first.",
      });
    } catch {
      setError({
        code: "INVALID_INPUT",
        message:
          "Could not read clipboard permissions. Press Ctrl+V / Cmd+V anywhere on the page to paste your screenshot.",
      });
    }
  }

  const showPasteFallbackAction =
    activeTab === "url" &&
    error !== null &&
    (Boolean(error.fallbackHint) || URL_PASTE_FALLBACK_CODES.has(error.code));

  return (
    <section
      aria-labelledby="target-event-heading"
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2
            id="target-event-heading"
            className="text-lg font-semibold text-slate-900"
          >
            1. Target Event
          </h2>
          <p className="text-sm text-slate-600">
            Upload a route file, paste course data, import from an event URL, or
            upload/paste an elevation chart image.
          </p>
        </div>
        {targetEvent && onClearEvent ? (
          <button
            type="button"
            onClick={() => {
              importRequestIdRef.current += 1;
              setLoadingState(false);
              setError(null);
              setUploadedFilename(null);
              setSelectedImageName(null);
              setImagePreviewUrl(null);
              onClearEvent();
            }}
            className="rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
          >
            Clear
          </button>
        ) : null}
      </div>

      {/* Mode Tabs */}
      <div
        role="tablist"
        aria-label="Target event input method"
        className="mt-4 flex flex-wrap gap-1 rounded-lg border border-slate-200 bg-slate-100 p-1"
      >
        <button
          id="tab-upload"
          type="button"
          role="tab"
          aria-selected={activeTab === "upload"}
          aria-controls="panel-upload"
          onClick={() => {
            setActiveTab("upload");
            setError(null);
          }}
          className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
            activeTab === "upload"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          Upload File
        </button>
        <button
          id="tab-paste"
          type="button"
          role="tab"
          aria-selected={activeTab === "paste"}
          aria-controls="panel-paste"
          onClick={() => {
            setActiveTab("paste");
            setError(null);
          }}
          className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
            activeTab === "paste"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          Paste Data
        </button>
        <button
          id="tab-url"
          type="button"
          role="tab"
          aria-selected={activeTab === "url"}
          aria-controls="panel-url"
          onClick={() => {
            setActiveTab("url");
            setError(null);
          }}
          className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
            activeTab === "url"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          Event URL
        </button>
        <button
          id="tab-image"
          type="button"
          role="tab"
          aria-selected={activeTab === "image"}
          aria-controls="panel-image"
          onClick={() => {
            setActiveTab("image");
            setError(null);
          }}
          className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
            activeTab === "image"
              ? "bg-white text-slate-900 shadow-sm"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          Elevation Image
        </button>
      </div>

      {/* Upload File Tab */}
      {activeTab === "upload" ? (
        <div
          id="panel-upload"
          role="tabpanel"
          aria-labelledby="tab-upload"
          className="mt-4 space-y-3"
        >
          <div>
            <label
              htmlFor="event-file-input"
              className="block text-sm font-medium text-slate-700"
            >
              Upload route file
            </label>
            <input
              id="event-file-input"
              type="file"
              accept=".gpx,.tcx,.csv"
              disabled={isLoading}
              onChange={handleFileChange}
              className="mt-1.5 block w-full cursor-pointer rounded-lg border border-slate-300 bg-slate-50 text-sm text-slate-700 file:mr-3 file:cursor-pointer file:border-0 file:bg-blue-600 file:px-3.5 file:py-2 file:text-sm file:font-medium file:text-white hover:file:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
            />
            <p className="mt-1 text-xs text-slate-500">
              Supports GPX, TCX, or CSV files up to 10 MB.
              {uploadedFilename ? ` Last selected: ${uploadedFilename}` : ""}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="upload-csv-dist-unit"
                className="block text-xs font-medium text-slate-600"
              >
                CSV Distance Unit
              </label>
              <select
                id="upload-csv-dist-unit"
                value={uploadCsvDistanceUnit}
                onChange={(e) =>
                  setUploadCsvDistanceUnit(e.target.value as DistanceUnit | "")
                }
                disabled={isLoading}
                className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800"
              >
                <option value="">Auto</option>
                <option value="m">Meters (m)</option>
                <option value="km">Kilometers (km)</option>
                <option value="mi">Miles (mi)</option>
              </select>
            </div>
            <div>
              <label
                htmlFor="upload-csv-ele-unit"
                className="block text-xs font-medium text-slate-600"
              >
                CSV Elevation Unit
              </label>
              <select
                id="upload-csv-ele-unit"
                value={uploadCsvElevationUnit}
                onChange={(e) =>
                  setUploadCsvElevationUnit(e.target.value as ElevationUnit | "")
                }
                disabled={isLoading}
                className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800"
              >
                <option value="">Auto</option>
                <option value="m">Meters (m)</option>
                <option value="ft">Feet (ft)</option>
              </select>
            </div>
          </div>
        </div>
      ) : null}

      {/* Paste Data Tab */}
      {activeTab === "paste" ? (
        <form
          id="panel-paste"
          role="tabpanel"
          aria-labelledby="tab-paste"
          noValidate
          onSubmit={handlePasteSubmit}
          className="mt-4 space-y-3"
        >
          <div>
            <label
              htmlFor="event-paste-textarea"
              className="block text-sm font-medium text-slate-700"
            >
              Paste GPX, TCX, CSV, or HTML
            </label>
            <textarea
              id="event-paste-textarea"
              rows={5}
              value={pasteContent}
              onChange={(e) => setPasteContent(e.target.value)}
              disabled={isLoading}
              placeholder="Paste XML GPX/TCX, distance/elevation CSV rows, or event webpage HTML..."
              className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800 shadow-inner focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label
                htmlFor="paste-format-select"
                className="block text-xs font-medium text-slate-600"
              >
                Data Format
              </label>
              <select
                id="paste-format-select"
                value={pasteFormat}
                onChange={(e) =>
                  setPasteFormat(e.target.value as EventFormat | "html")
                }
                disabled={isLoading}
                className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800"
              >
                <option value="auto">Auto-detect</option>
                <option value="gpx">GPX</option>
                <option value="tcx">TCX</option>
                <option value="csv">CSV</option>
                <option value="html">HTML</option>
              </select>
            </div>
            {(pasteFormat === "csv" || pasteFormat === "auto") ? (
              <>
                <div>
                  <label
                    htmlFor="paste-csv-dist-unit"
                    className="block text-xs font-medium text-slate-600"
                  >
                    CSV Distance Unit
                  </label>
                  <select
                    id="paste-csv-dist-unit"
                    value={pasteCsvDistanceUnit}
                    onChange={(e) =>
                      setPasteCsvDistanceUnit(e.target.value as DistanceUnit | "")
                    }
                    disabled={isLoading}
                    className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800"
                  >
                    <option value="">Auto</option>
                    <option value="m">Meters (m)</option>
                    <option value="km">Kilometers (km)</option>
                    <option value="mi">Miles (mi)</option>
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="paste-csv-ele-unit"
                    className="block text-xs font-medium text-slate-600"
                  >
                    CSV Elevation Unit
                  </label>
                  <select
                    id="paste-csv-ele-unit"
                    value={pasteCsvElevationUnit}
                    onChange={(e) =>
                      setPasteCsvElevationUnit(e.target.value as ElevationUnit | "")
                    }
                    disabled={isLoading}
                    className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800"
                  >
                    <option value="">Auto</option>
                    <option value="m">Meters (m)</option>
                    <option value="ft">Feet (ft)</option>
                  </select>
                </div>
              </>
            ) : null}
          </div>

          {pasteFormat === "html" || pasteFormat === "auto" ? (
            <div>
              <label
                htmlFor="paste-source-url-input"
                className="block text-xs font-medium text-slate-600"
              >
                Base / Source URL (optional, for relative links)
              </label>
              <input
                id="paste-source-url-input"
                type="url"
                value={pasteSourceUrl}
                onChange={(e) => setPasteSourceUrl(e.target.value)}
                disabled={isLoading}
                placeholder="https://example.com/races/my-event/"
                className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
              />
            </div>
          ) : null}

          <button
            type="submit"
            disabled={isLoading}
            className="inline-flex items-center justify-center rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isLoading ? "Parsing..." : "Parse Event Data"}
          </button>
        </form>
      ) : null}

      {/* Event URL Tab */}
      {activeTab === "url" ? (
        <form
          id="panel-url"
          role="tabpanel"
          aria-labelledby="tab-url"
          noValidate
          onSubmit={handleUrlSubmit}
          className="mt-4 space-y-3"
        >
          <div>
            <label
              htmlFor="event-url-input"
              className="block text-sm font-medium text-slate-700"
            >
              Event webpage URL
            </label>
            <input
              id="event-url-input"
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              disabled={isLoading}
              placeholder="https://www.halfmarathons.net/races/covered-bridges-half-marathon/"
              className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <button
            type="submit"
            disabled={isLoading}
            className="inline-flex items-center justify-center rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isLoading ? "Importing..." : "Import Event"}
          </button>
        </form>
      ) : null}

      {/* Elevation Image Tab */}
      {activeTab === "image" ? (
        <div
          id="panel-image"
          role="tabpanel"
          aria-labelledby="tab-image"
          className="mt-4 space-y-3"
        >
          <div>
            <label
              htmlFor="event-image-name-input"
              className="block text-xs font-medium text-slate-600"
            >
              Event name (optional)
            </label>
            <input
              id="event-image-name-input"
              type="text"
              value={imageEventName}
              onChange={(e) => setImageEventName(e.target.value)}
              disabled={isLoading}
              placeholder="e.g. Vermont 10 Miler"
              className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>

          <div>
            <label
              htmlFor="event-image-input"
              className="block text-sm font-medium text-slate-700"
            >
              Upload elevation chart image
            </label>
            <input
              id="event-image-input"
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              disabled={isLoading}
              onChange={handleImageFileChange}
              className="mt-1.5 block w-full cursor-pointer rounded-lg border border-slate-300 bg-slate-50 text-sm text-slate-700 file:mr-3 file:cursor-pointer file:border-0 file:bg-blue-600 file:px-3.5 file:py-2 file:text-sm file:font-medium file:text-white hover:file:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
            />
            <p className="mt-1 text-xs text-slate-500">
              Supports PNG, JPEG, WebP, or GIF charts up to 10 MB. Gemini
              samples 1-mile intervals and imputes between-mile elevation changes.
              {selectedImageName ? ` Last selected: ${selectedImageName}` : ""}
            </p>
          </div>

          <div
            ref={pasteZoneRef}
            id="image-paste-zone"
            tabIndex={0}
            role="region"
            aria-label="Paste elevation chart image"
            onPaste={handlePasteZonePaste}
            onDragOver={(e) => {
              e.preventDefault();
            }}
            onDrop={handleImageDrop}
            className="rounded-lg border-2 border-dashed border-slate-300 bg-slate-50/70 p-4 text-center transition focus:border-blue-500 focus:bg-blue-50/40 focus:outline-none"
          >
            <p className="text-sm font-medium text-slate-700">
              Paste an elevation chart screenshot here (or anywhere on the page)
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Click here and press Ctrl+V / Cmd+V, drop an image file, or read
              from clipboard.
            </p>
            <button
              type="button"
              disabled={isLoading}
              onClick={handleClipboardReadClick}
              className="mt-2.5 inline-flex items-center rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 shadow-xs transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Paste from Clipboard
            </button>
          </div>

          {imagePreviewUrl ? (
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-2">
              <p className="mb-1 text-xs font-medium text-slate-500">
                Uploaded / Pasted Chart Image
              </p>
              <Image
                src={imagePreviewUrl}
                alt={selectedImageName || "Elevation chart image preview"}
                width={480}
                height={140}
                unoptimized
                className="max-h-36 w-full rounded border border-slate-200 bg-white object-contain"
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Loading Indicator */}
      {isLoading ? (
        <div
          role="status"
          className="mt-3 flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-800"
        >
          <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-blue-600 border-t-transparent" />
          <span>Importing target event profile...</span>
        </div>
      ) : null}

      {/* Error & Fallback Hint */}
      {error ? (
        <div
          role="alert"
          className="mt-3 space-y-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
        >
          <p className="font-medium">{error.message}</p>
          {error.fallbackHint ? (
            <p className="text-xs text-red-700">{error.fallbackHint}</p>
          ) : null}
          {showPasteFallbackAction ? (
            <button
              type="button"
              onClick={() => {
                if (isSafeHttpUrl(urlInput)) {
                  setPasteSourceUrl(urlInput.trim());
                }
                setActiveTab("paste");
                setError(null);
              }}
              className="inline-flex items-center rounded-md border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-100"
            >
              Switch to Paste Data
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Imported Target Event Summary */}
      {targetEvent ? (
        <div className="mt-5 space-y-3 rounded-lg border border-emerald-200 bg-emerald-50/50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold text-slate-900">
                {targetEvent.name}
              </h3>
              <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-medium uppercase text-slate-700">
                {targetEvent.sourceType}
              </span>
              {targetEvent.isEstimated ? (
                <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800">
                  Estimated Profile
                </span>
              ) : null}
            </div>
            {isSafeHttpUrl(targetEvent.sourceUrl) ? (
              <a
                href={targetEvent.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-medium text-blue-700 underline hover:text-blue-900"
              >
                Event Source
              </a>
            ) : null}
          </div>

          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-md bg-white p-2.5 shadow-xs">
              <dt className="text-xs text-slate-500">Distance</dt>
              <dd className="text-sm font-semibold text-slate-900">
                {formatDistance(targetEvent.distanceMeters, unit)}
              </dd>
            </div>
            <div className="rounded-md bg-white p-2.5 shadow-xs">
              <dt className="text-xs text-slate-500">Elevation Gain</dt>
              <dd className="text-sm font-semibold text-slate-900">
                {formatElevation(targetEvent.elevationGainMeters, unit)}
              </dd>
            </div>
            <div className="rounded-md bg-white p-2.5 shadow-xs">
              <dt className="text-xs text-slate-500">Elevation Loss</dt>
              <dd className="text-sm font-semibold text-slate-900">
                {formatElevation(targetEvent.elevationLossMeters, unit)}
              </dd>
            </div>
            <div className="rounded-md bg-white p-2.5 shadow-xs">
              <dt className="text-xs text-slate-500">Min / Max Ele</dt>
              <dd className="text-sm font-semibold text-slate-900">
                {formatElevation(targetEvent.minElevationMeters, unit)} /{" "}
                {formatElevation(targetEvent.maxElevationMeters, unit)}
              </dd>
            </div>
          </dl>

          {targetEvent.warnings && targetEvent.warnings.length > 0 ? (
            <ul className="list-disc space-y-1 pl-5 text-xs text-amber-800">
              {targetEvent.warnings.map((warning, idx) => (
                <li key={`${idx}-${warning.slice(0, 24)}`}>{warning}</li>
              ))}
            </ul>
          ) : null}

          {previewData.length > 0 ? (
            <div
              aria-label="Target event elevation preview"
              className="rounded-md border border-slate-200 bg-white p-2"
            >
              <p className="mb-1 text-xs font-medium text-slate-500">
                Target Elevation Profile Preview
              </p>
              <div className="h-[110px] w-full">
                <ResponsiveContainer
                  width="100%"
                  height={110}
                  initialDimension={{ width: 420, height: 110 }}
                >
                  <AreaChart
                    data={previewData}
                    margin={{ top: 4, right: 8, bottom: 0, left: 0 }}
                  >
                    <XAxis
                      dataKey="dist"
                      type="number"
                      domain={["dataMin", "dataMax"]}
                      tick={{ fontSize: 10 }}
                      tickFormatter={(v) => `${Number(v).toFixed(1)}`}
                    />
                    <YAxis
                      width={38}
                      tick={{ fontSize: 10 }}
                      domain={["auto", "auto"]}
                    />
                    <Tooltip content={<EventPreviewTooltip unit={unit} />} />
                    <Area
                      type="monotone"
                      dataKey="ele"
                      stroke="#2563eb"
                      fill="#93c5fd"
                      fillOpacity={0.35}
                      strokeWidth={2}
                      isAnimationActive={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
