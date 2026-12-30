import { type CSSProperties, lazy, Suspense, useRef, useState } from 'react';
import type { WorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import { imageAttachmentName } from '../attachmentNames';
import type { ImageAttachment } from '../types';
import { useTranslation } from 'react-i18next';
import { CloseIcon, HelperIcon } from '@/components/icons';
import { FileIcon, resolveFileTypeLabel } from '@/components/file-icon';
import type { ParsedFileMention } from '../fileMentions';
import type { ParsedInputSessionMention } from '../sessionMentionsInput';

const AttachmentQuickLook = lazy(() => import('./AttachmentQuickLook'));

interface FileMentionChipsProps {
  fileService: WorkspaceFileService;
  images: readonly ImageAttachment[];
  onRemoveImage: (id: string) => void;
  mentions: readonly ParsedFileMention[];
  onRemove: (mention: ParsedFileMention) => void;
  agentMentions?: readonly ParsedInputSessionMention[];
  onRemoveAgent?: (mention: ParsedInputSessionMention) => void;
}

/**
 * Compact strip of typed Agent, file, and folder reference badges shown above
 * the textarea whenever the input contains `@Agent` or `@file`/`@folder`
 * references. Gives clear visual separation (distinct icon, color, border,
 * tooltip, and one-click remove) while keeping text editing smooth.
 */
export function FileMentionChips({
  fileService, images, onRemoveImage,
  mentions,
  onRemove,
  agentMentions = [],
  onRemoveAgent,
}: FileMentionChipsProps) {
  const { t } = useTranslation('chat');
  if (!images.length && mentions.length === 0 && agentMentions.length === 0) return null;

  return (
    <div
      data-testid="chat-input-file-mention-chips"
      className="flex flex-wrap items-center max-h-[30vh] gap-3 overflow-auto px-4 pt-3 pb-2"
      aria-label={t('input.referencesListAria')}
    >
      {images.map(image => (
        <AttachmentChip
          key={image.id}
          name={imageAttachmentName(image)}
          src={image.preview}
          onRemove={() => onRemoveImage(image.id)}
          fileService={fileService}
        />
      ))}
      {agentMentions.map((mention) => {
        const fullTitle = mention.teamName
          ? `${mention.teamName} · ${mention.name}`
          : `${t('input.agentReferenceLabel')}: ${mention.name}`;
        return (
          <span
            key={`agent:${mention.start}:${mention.end}:${mention.sessionId}`}
            data-mention-kind="agent"
            data-session-mention={mention.sessionId}
            title={fullTitle}
            className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--accent)]/30 bg-[var(--accent)]/10 px-2 py-0.5 text-xs font-medium text-[var(--accent)] transition-colors"
          >
            <HelperIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="max-w-56 truncate">{mention.name}</span>
            {onRemoveAgent && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemoveAgent(mention);
                }}
                aria-label={t('input.removeReference', { name: mention.name })}
                title={t('input.removeReference', { name: mention.name })}
                className="-mr-0.5 flex size-4 shrink-0 items-center justify-center rounded transition-colors hover:bg-[var(--accent)]/15"
              >
                <CloseIcon className="size-3" />
              </button>
            )}
          </span>
        );
      })}
      {mentions.map((mention) => {
        const isFolder = mention.kind === 'folder';
        const kindLabel = isFolder
          ? t('input.folderReferenceLabel')
          : t('input.fileReferenceLabel');
        const fullTitle = mention.lineRange
          ? `${kindLabel}: ${mention.path}${mention.lineRange}`
          : `${kindLabel}: ${mention.path}`;

        return (
          <AttachmentChip
            key={`${mention.start}:${mention.end}:${mention.raw}`}
            name={mention.label}
            lineRange={mention.lineRange}
            title={fullTitle}
            path={mention.path}
            folder={isFolder}
            fileService={fileService}
            onRemove={() => onRemove(mention)}
          />
        );
      })}
    </div>
  );
}

function AttachmentChip({ name, lineRange, title, path, folder, src, fileService, onRemove }: {
  name: string;
  lineRange?: string;
  title?: string;
  path?: string;
  folder?: boolean;
  src?: string;
  fileService: WorkspaceFileService;
  onRemove: () => void;
}) {
  const { t } = useTranslation('chat');
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const removeLabel = src ? t('input.deleteImage') : t('input.removeReference', { name });
  const filename = lineRange && !folder ? name.slice(0, -lineRange.length) : name;
  return (
    <span
      className="group relative max-w-full"
      data-mention-kind={folder ? 'folder' : src ? 'image' : 'file'}
      title={title ?? name}
    >
      <button
        type="button"
        ref={trigger}
        disabled={folder}
        aria-label={name}
        onClick={() => setOpen(true)}
        className={`flex h-16 max-w-full items-center overflow-hidden rounded-[var(--radius-card)] border border-[var(--line)] bg-[var(--paper-inset)] text-xs text-[var(--ink)] enabled:hover:border-[var(--line-strong)] enabled:hover:bg-[color-mix(in_srgb,var(--ink-muted)_10%,var(--paper-inset))] focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${src ? 'w-16 gap-2' : 'w-48 gap-2.5 px-2.5 text-left'}`}
      >
        {src ? <img src={src} alt="attachment" className="size-full object-cover" /> : (
          <FileChipContent filename={filename} name={name} folder={folder} />
        )}
      </button>
      <button
        type="button"
        className="absolute -right-2 -top-2 flex size-6 items-center justify-center rounded-full border border-[var(--line)] bg-[var(--paper-elevated)] text-[var(--ink-muted)] opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 hover:text-[var(--ink)] focus-visible:ring-2 focus-visible:ring-[var(--accent)] [@media(hover:none)]:opacity-100"
        aria-label={removeLabel}
        title={removeLabel}
        onClick={event => {
          event.stopPropagation();
          onRemove();
        }}
      >
        <CloseIcon className="size-3" />
      </button>
      {open && (
        <Suspense fallback={null}>
          <AttachmentQuickLook
            name={name}
            src={src}
            path={path}
            fileService={fileService}
            onClose={() => {
              setOpen(false);
              trigger.current?.focus({ preventScroll: true });
            }}
          />
        </Suspense>
      )}
    </span>
  );
}

function FileChipContent({ filename, name, folder }: { filename: string; name: string; folder?: boolean }) {
  const { t } = useTranslation('chat');
  const { tone, label } = resolveFileTypeLabel(filename, { folder, t });
  return (
    <>
      <span
        style={{ '--chip-tone': 'var(--file-icon-' + tone + ')' } as CSSProperties}
        className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] border
          bg-[color-mix(in_srgb,var(--chip-tone)_11%,var(--paper-elevated))]
          border-[color:color-mix(in_srgb,var(--chip-tone)_24%,transparent)]
          text-[color:color-mix(in_srgb,var(--chip-tone)_68%,var(--ink))]
          dark:bg-[color-mix(in_srgb,var(--chip-tone)_16%,var(--paper-elevated))]
          dark:border-[color:color-mix(in_srgb,var(--chip-tone)_30%,transparent)]
          dark:text-[color:color-mix(in_srgb,var(--chip-tone)_78%,var(--ink))]"
      >
        <FileIcon name={filename} nodeKind={folder ? 'directory' : 'file'} size="regular" colorMode="inherit" />
      </span>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="truncate text-xs font-semibold leading-[1.38] text-[var(--ink)]">{name}</span>
        <span aria-hidden="true" className="truncate text-xs font-medium leading-[1.35] text-[var(--ink-muted)]">{label}</span>
      </span>
    </>
  );
}
