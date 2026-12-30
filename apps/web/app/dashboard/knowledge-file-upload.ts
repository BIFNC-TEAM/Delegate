import type { KnowledgeAssetRecord } from "@delegate/web-data";
type UploadSummary = Pick<KnowledgeAssetRecord, "id" | "title" | "kind" | "status" | "originalFileName">;
export type FileUploadResponse<T extends UploadSummary = KnowledgeAssetRecord> = {
  asset: T;
  upload: {
    outcome: "created" | "replaced" | "skipped_duplicate";
    conflictType?: "exact" | "same_name";
    conflictAssetId?: string;
  };
};

export function uploadKnowledgeFile(
  activeSlug: string, form: FormData, onProgress: (progress: number) => void, uploadScale: number, view: "files",
): Promise<FileUploadResponse<UploadSummary>>;
export function uploadKnowledgeFile(
  activeSlug: string, form: FormData, onProgress: (progress: number) => void, uploadScale?: number,
): Promise<FileUploadResponse>;
export function uploadKnowledgeFile(
  activeSlug: string,
  form: FormData,
  onProgress: (progress: number) => void,
  uploadScale = 78,
  view?: "files",
): Promise<FileUploadResponse<UploadSummary>> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", "/api/dashboard/knowledge-assets" + (view === "files" ? "?view=files" : ""));
    request.setRequestHeader("X-Delegate-Representative", activeSlug);
    request.upload.addEventListener("progress", (event) => {
      if (!event.lengthComputable) return;
      onProgress(
        Math.max(
          1,
          Math.min(uploadScale, Math.round((event.loaded / event.total) * uploadScale)),
        ),
      );
    });
    request.addEventListener("load", () => {
      let payload: FileUploadResponse<UploadSummary> & { error?: string };
      try {
        payload = JSON.parse(request.responseText);
      } catch {
        reject(new Error(`Request failed (${request.status || 0})`));
        return;
      }
      if (request.status < 200 || request.status >= 300) {
        reject(
          new Error(payload.error || `Request failed (${request.status})`),
        );
        return;
      }
      onProgress(uploadScale === 100 ? 100 : 80);
      resolve(payload);
    });
    request.addEventListener("error", () =>
      reject(new Error("Network error while uploading file")),
    );
    request.addEventListener("abort", () =>
      reject(new Error("File upload was cancelled")),
    );
    request.send(form);
  });
}
