// Conversion state for a set of files: queue, per-file progress, output folder.

import { useCallback, useEffect, useState } from "react";

import { chooseOutputDir, convert, exportEdits, exportVideo, getSettings, resetOutputDir, subscribeToJobs, type EditItem } from "./platform";
import type { ExportClip, VideoRecipe } from "./video";
import type { FileEntry, QueuedJob } from "./types";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface JobState {
  jobId: number | null;
  target: string;
  outputName: string | null;
  status: JobStatus;
  fraction: number;
  error?: string;
}

export interface BatchSummary {
  target: string | null;
  total: number;
  done: number;
  failed: number;
  active: number;
  /** Average progress of the current batch, 0..1. */
  fraction: number;
  /** A finished job whose output can be revealed. */
  revealJobId: number | null;
  /** Every finished job (their outputs can be copied). */
  doneJobIds: number[];
}

export function useConversion() {
  // Latest job per file id.
  const [jobs, setJobs] = useState<Record<number, JobState>>({});
  const [folder, setFolder] = useState<string | null>(null);
  // The saved default folder (Settings) is where new conversions go.
  useEffect(() => {
    getSettings().then(
      (s) => setFolder(s.outputDirName),
      () => {},
    );
  }, []);

  useEffect(
    () =>
      subscribeToJobs((event) =>
        setJobs((prev) => {
          const entry = Object.entries(prev).find(([, j]) => j.jobId === event.id);
          if (!entry) return prev;
          const [fileId, job] = entry;
          const next: JobState = { ...job };
          switch (event.type) {
            case "started":
              next.status = "running";
              break;
            case "progress":
              next.fraction = event.fraction;
              break;
            case "finished":
              Object.assign(next, { status: "done", fraction: 1 });
              break;
            case "failed":
              Object.assign(next, { status: "failed", error: event.error });
              break;
            case "cancelled":
              next.status = "cancelled";
              break;
          }
          return { ...prev, [fileId]: next };
        }),
      ),
    [],
  );

  const track = useCallback((queued: QueuedJob[], target: string) => {
    setJobs((prev) => {
      const next = { ...prev };
      for (const q of queued) {
        next[q.fileId] = q.error
          ? { jobId: null, target, outputName: null, status: "failed", fraction: 0, error: q.error }
          : { jobId: q.jobId, target, outputName: q.outputName, status: "queued", fraction: 0 };
      }
      return next;
    });
  }, []);

  const start = useCallback(
    async (files: FileEntry[], target: string, quality: string) => {
      track(
        await convert(
          files.map((f) => f.id),
          target,
          quality,
        ),
        target,
      );
    },
    [track],
  );

  /** Exports edited images; `target` may differ per item group, so callers group them. */
  const startEdits = useCallback(
    async (items: EditItem[], target: string, quality: string, nameSuffix: string) => {
      track(await exportEdits(items, target, quality, nameSuffix), target);
    },
    [track],
  );

  /** Exports one edited video. */
  const startVideo = useCallback(
    async (fileId: number, recipe: VideoRecipe, clips: ExportClip[], target: string, quality: string, nameSuffix: string) => {
      track([await exportVideo(fileId, recipe, clips, target, quality, nameSuffix)], target);
    },
    [track],
  );

  const pickFolder = useCallback(async () => {
    const name = await chooseOutputDir();
    if (name) setFolder(name);
  }, []);

  const useOriginalFolders = useCallback(async () => {
    await resetOutputDir();
    setFolder(null);
  }, []);

  return { jobs, folder, start, startEdits, startVideo, pickFolder, useOriginalFolders };
}

/** Progress of the latest batch over `files`. */
export function summarize(files: FileEntry[], jobs: Record<number, JobState>): BatchSummary {
  const states = files.map((f) => jobs[f.id]).filter((j): j is JobState => Boolean(j));
  const done = states.filter((j) => j.status === "done");
  return {
    target: states[0]?.target ?? null,
    total: states.length,
    done: done.length,
    failed: states.filter((j) => j.status === "failed").length,
    active: states.filter((j) => j.status === "queued" || j.status === "running").length,
    fraction: states.length ? states.reduce((sum, j) => sum + (j.status === "done" ? 1 : j.fraction), 0) / states.length : 0,
    revealJobId: done[0]?.jobId ?? null,
    doneJobIds: done.map((j) => j.jobId).filter((id): id is number => id != null),
  };
}
