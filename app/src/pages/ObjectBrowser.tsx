import type { CopyPrefixRequest, CopyRequest, DeletePrefixRequest, S3ObjectContent } from "@api/schema/s3";
import type { Query } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useState } from "react";
import { toast } from "sonner";
import { useConfirm } from "@/components/ConfirmDialog";
import { CopyMoveModal } from "@/components/CopyMoveModal";
import { FilePreviewDialog } from "@/components/FilePreviewDialog";
import { NewFileModal } from "@/components/NewFileModal";
import { ObjectBrowserToolbar } from "@/components/ObjectBrowserToolbar";
import { ObjectListTable } from "@/components/ObjectListTable";
import { type UploadDraft, UploadModal } from "@/components/UploadModal";
import { type Listing, listingOf, useObjectBrowser } from "@/hooks/useObjectBrowser";
import { useProfileApi } from "@/hooks/useProfileApi";
import { bucketPath, downloadPath, downloadPrefixPath, objectPath } from "@/lib/api";
import { reportError } from "@/lib/errors";
import { fileExtension, getDualPreviewKind, IMAGE_EXTENSIONS } from "@/lib/file-utils";
import { useAppMutation } from "@/lib/query-client";
import type { CopyMove, CopyMoveTarget, PreviewFile, PutObject } from "@/types/s3";

const route = getRouteApi("/$profile/s3/$bucket");

function folderPrefix(destination: string): string {
  return destination.endsWith("/") ? destination : `${destination}/`;
}

export function ObjectBrowser() {
  const { profile, bucket } = route.useParams();
  const { prefix } = route.useSearch();
  const api = useProfileApi();

  const {
    items,
    loading,
    error,
    viewMode,
    setViewMode,
    refresh,
    toggleFolder,
    filterText,
    setFilterText,
    currentPage,
    setCurrentPage,
    pageTokens,
    pageSize,
    setPageSize,
  } = useObjectBrowser(bucket, prefix);

  const [preview, setPreview] = useState<PreviewFile | null>(null);
  const [copyMoveTarget, setCopyMoveTarget] = useState<CopyMoveTarget | null>(null);
  const [uploadDraft, setUploadDraft] = useState<UploadDraft | null>(null);
  const [newFilePrefix, setNewFilePrefix] = useState<string | null>(null);

  const [selectedIndex, setSelectedIndex] = useState<number>(-1);
  const navigate = useNavigate();
  const confirm = useConfirm();

  const listingMatches = (query: Query, match: (listing: Listing) => boolean) => {
    const listing = listingOf(query, profile, bucket);
    return listing !== null && match(listing);
  };
  const contains = (listing: Listing, key: string) => key.startsWith(listing.prefix);
  const within = (listing: Listing, folder: string) => listing.prefix.startsWith(folder);

  const deleteObject = useAppMutation({
    mutationFn: (key: string) => api.delete(objectPath(bucket, key)),
    error: "Failed to delete file",
    success: "File deleted successfully",
    invalidates: (query, key) => listingMatches(query, (listing) => contains(listing, key)),
  });

  const deleteFolder = useAppMutation({
    mutationFn: (folder: string) =>
      api.post(`${bucketPath(bucket)}/delete-prefix`, { prefix: folder } satisfies DeletePrefixRequest),
    error: "Failed to delete folder",
    success: "Folder deleted successfully",
    invalidates: (query, folder) =>
      listingMatches(query, (listing) => contains(listing, folder) || within(listing, folder)),
  });

  const putObject = useAppMutation({
    mutationFn: ({ key, body }: PutObject) => {
      const formData = new FormData();
      formData.append("file", body);
      return api.upload(objectPath(bucket, key), formData);
    },
    error: ({ verb }) => `Failed to ${verb} file`,
    success: ({ verb }) => `File ${verb === "save" ? "saved" : "uploaded"} successfully`,
    invalidates: (query, { key }) => listingMatches(query, (listing) => contains(listing, key)),
  });

  const copyMove = useAppMutation({
    mutationFn: ({ action, key, isFolder, destination }: CopyMove) =>
      isFolder
        ? api.post("s3/copy-prefix", {
            source_bucket: bucket,
            source_prefix: key,
            destination_bucket: bucket,
            destination_prefix: folderPrefix(destination),
            move: action === "move",
          } satisfies CopyPrefixRequest)
        : api.post("s3/copy", {
            source_bucket: bucket,
            source_key: key,
            destination_bucket: bucket,
            destination_key: destination,
            move: action === "move",
          } satisfies CopyRequest),
    error: ({ action, isFolder }) => `Failed to ${action} ${isFolder ? "folder" : "file"}`,
    success: ({ action, isFolder }) =>
      `${isFolder ? "Folder" : "File"} ${action === "copy" ? "copied" : "moved"} successfully`,
    invalidates: (query, { key, isFolder, destination }) => {
      const target = isFolder ? folderPrefix(destination) : destination;
      return listingMatches(
        query,
        (listing) =>
          contains(listing, key) ||
          contains(listing, target) ||
          (isFolder && (within(listing, key) || within(listing, target))),
      );
    },
  });

  const activeIndex = Math.min(selectedIndex, items.length - 1);
  const activeItem = activeIndex >= 0 ? items[activeIndex] : undefined;

  const showMedia = (key: string, kind: "image" | "pdf" | "docx") =>
    setPreview({ kind, key, url: api.url(downloadPath(bucket, key, kind !== "docx")) });

  const handleView = async (key: string) => {
    const ext = fileExtension(key);
    const isDual = !!getDualPreviewKind(key);

    if (!isDual && ext && IMAGE_EXTENSIONS.has(ext)) return showMedia(key, "image");
    if (ext === "pdf") return showMedia(key, "pdf");
    if (ext === "docx") return showMedia(key, "docx");

    try {
      const response = await api.get<S3ObjectContent>(objectPath(bucket, key));
      if ((!isDual || response.Content === null) && response.ContentType?.toLowerCase().startsWith("image/")) {
        showMedia(key, "image");
      } else if (response.Content !== null) {
        setPreview({ kind: "text", key, content: response.Content });
      } else {
        toast.error("Binary file or empty content");
      }
    } catch (err) {
      reportError("Failed to load file", err);
    }
  };

  const handleDelete = async (key: string) => {
    const ok = await confirm({
      title: "Delete file",
      description: `Are you sure you want to delete ${key}?`,
      confirmText: "Delete",
      destructive: true,
    });
    if (ok) deleteObject.mutate(key);
  };

  const handleDeleteFolder = async (folderPrefix: string) => {
    const ok = await confirm({
      title: "Delete folder",
      description: `Delete folder ${folderPrefix} and all its contents?`,
      confirmText: "Delete",
      destructive: true,
    });
    if (ok) deleteFolder.mutate(folderPrefix);
  };

  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (preview || copyMoveTarget || uploadDraft || newFilePrefix !== null) return;
    if (
      e.target instanceof Element &&
      e.target.closest("input, textarea, select, [contenteditable], [role='dialog']")
    ) {
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex(Math.min(activeIndex + 1, items.length - 1));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex(Math.max(activeIndex - 1, 0));
      return;
    }
    if (!activeItem) return;

    const isFolder = activeItem.type === "folder";
    if (e.key === "Enter") {
      if (isFolder) {
        void navigate({ to: "/$profile/s3/$bucket", params: { profile, bucket }, search: { prefix: activeItem.key } });
      } else {
        void handleView(activeItem.key);
      }
    } else if (e.key === "ArrowRight") {
      if (isFolder && !activeItem.isExpanded) toggleFolder(activeItem.key);
    } else if (e.key === "ArrowLeft") {
      if (isFolder && activeItem.isExpanded) toggleFolder(activeItem.key);
    } else if (e.key === "Delete") {
      if (isFolder) void handleDeleteFolder(activeItem.key);
      else void handleDelete(activeItem.key);
    }
  });

  useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleCreateFile = (key: string) => setPreview({ kind: "text", key, content: "{}" });

  const handleSave = (content: string) => {
    if (!preview) return;
    putObject.mutate(
      { key: preview.key, body: new Blob([content], { type: "text/plain" }), verb: "save" },
      { onSuccess: () => setPreview(null) },
    );
  };

  const handleDownload = (key: string) => {
    window.open(api.url(downloadPath(bucket, key)), "_blank", "noopener,noreferrer");
  };

  const handleDownloadFolder = (prefix: string) => {
    window.open(api.url(downloadPrefixPath(bucket, prefix)), "_blank", "noopener,noreferrer");
  };

  if (error) return <div className="p-6 text-red-500">Error: {error}</div>;

  return (
    <div className="p-6">
      <ObjectBrowserToolbar
        bucket={bucket}
        prefix={prefix}
        onNewFile={() => setNewFilePrefix(prefix)}
        onUpload={() => setUploadDraft({ file: null })}
        onRefresh={refresh}
        viewMode={viewMode}
        setViewMode={setViewMode}
        filterText={filterText}
        onFilterChange={setFilterText}
        currentPage={currentPage}
        onPageChange={setCurrentPage}
        pageTokens={pageTokens}
        pageSize={pageSize}
        onPageSizeChange={setPageSize}
      />

      <ObjectListTable
        items={items}
        loading={loading}
        bucket={bucket}
        selectedIndex={activeIndex}
        onView={handleView}
        onDownload={handleDownload}
        onCopyMove={setCopyMoveTarget}
        onDelete={handleDelete}
        onDeleteFolder={handleDeleteFolder}
        onDownloadFolder={handleDownloadFolder}
        onToggleFolder={toggleFolder}
        onFileDrop={(file) => setUploadDraft({ file })}
        viewMode={viewMode}
      />

      <FilePreviewDialog file={preview} onClose={() => setPreview(null)} onSave={handleSave} />

      <CopyMoveModal target={copyMoveTarget} onClose={() => setCopyMoveTarget(null)} copyMove={copyMove} />

      <UploadModal draft={uploadDraft} onClose={() => setUploadDraft(null)} upload={putObject} currentPrefix={prefix} />

      <NewFileModal prefix={newFilePrefix} onClose={() => setNewFilePrefix(null)} onCreate={handleCreateFile} />
    </div>
  );
}
