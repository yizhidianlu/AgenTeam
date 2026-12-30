import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { ToastProvider } from '@/components/Toast';
import SimpleChatInput from '../SimpleChatInput';
import { readFileSync } from 'node:fs';
import type { SimpleChatInputHandle, SimpleChatInputProps } from './types';

const fileServiceMocks = vi.hoisted(() => ({
  importFiles: vi.fn(async () => ({ success: true, files: [] })),
  deleteFile: vi.fn(async () => ({ success: true })),
  copyPaths: vi.fn(async () => ({ success: true, copiedFiles: [] as Array<{ targetPath: string }> })),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({
    isAvailable: true,
    readPreview: async () => ({ content: '<b>plain</b>' }),
    listSlashCommands: vi.fn(async () => ({ success: true, commands: [] })),
    prepareUserImageAttachments: async ({ paths }: { paths: string[] }) => ({
      attachments: paths.map(name => ({ id: name, relativePath: 'session/' + name, name, mimeType: 'image/png', sizeBytes: 3 })),
      errors: [],
    }),
    importBase64Files: fileServiceMocks.importFiles,
    copyPaths: fileServiceMocks.copyPaths,
    addGitignore: vi.fn(async () => ({ success: true })),
    deleteFile: fileServiceMocks.deleteFile,
  }),
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: { chatSendShortcut: 'enter' },
    providers: [], projects: [], agentWorkspaces: [],
  }),
}));

vi.mock('@/utils/attachmentUrl', () => ({ resolveAttachmentUrl: () => 'data:image/png;base64,YWJj' }));

function renderComposer(props: Partial<SimpleChatInputProps> = {}) {
  const ref = createRef<SimpleChatInputHandle>();
  const onSend = vi.fn<SimpleChatInputProps['onSend']>(async () => true);
  const view = render(
    <ToastProvider>
      <ImagePreviewProvider>
        <SimpleChatInput ref={ref} isLoading={false} onSend={onSend} workspacePath="/workspace" providerAvailable {...props} />
      </ImagePreviewProvider>
    </ToastProvider>
  );
  return { ...view, ref };
}

vi.mock('@/config/services/providerService', async importOriginal => ({
  ...await importOriginal<typeof import('@/config/services/providerService')>(),
  modelSupportsModality: () => false,
}));

const photo = () => new File(['abc'], 'photo.png', { type: 'image/png' });

it('passes images through launcher validation and Chat review startup with draft recovery', () => {
  const page = (name: string) => readFileSync('src/renderer/pages/' + name + '.tsx', 'utf8');
  const launcher = page('Launcher');
  const chat = page('Chat');
  expect.soft(launcher.match(/evaluatePeerReviewSend\(\{[^}]+/)?.[0]).toMatch(/,\s*images,/);
  expect.soft(chat.match(/startReviewForPrompt\(launchMessage.text,[^}]+/)?.[0]).toContain('images: launchMessage.images');
  expect(chat).toMatch(/outcome !== 'started'\) throw[^]*?catch[^]*?setImages\(launchMessage.images\)/);
  expect(chat.includes('onAttachmentSignatureChange={setAttachmentSignature}')).toBe(true);
});

it.each(['', 'inspect'])('sends actual images with text "%s" despite owner limits', async text => {
  const onSend = vi.fn(async () => true);
  const signature = vi.fn();
  const { ref } = renderComposer({ peerReviewActive: true, runtimeSupportsImageInput: false, onSend, onAttachmentSignatureChange: signature });
  act(() => ref.current!.setValue(text));
  await act(() => ref.current!.processDroppedFiles([photo()]));
  await waitFor(() => expect(ref.current!.getImages()).toHaveLength(1));
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  await waitFor(() => expect(onSend).toHaveBeenCalledWith(text, [expect.objectContaining({ file: expect.any(File) })], undefined, undefined, expect.any(Function)));
  await waitFor(() => expect(signature).toHaveBeenLastCalledWith('[[],null]'));
});

it('retains the draft, chip and upload record on rejected review', async () => {
  const onSend = vi.fn(async () => false);
  const { ref, container } = renderComposer({ peerReviewActive: true, runtimeSupportsImageInput: false, onSend });
  const path = 'agenteam_files/report 1.pdf';
  fileServiceMocks.copyPaths.mockResolvedValueOnce({ success: true, copiedFiles: [{ targetPath: path }] });
  act(() => ref.current!.setValue('inspect '));
  await act(async () => { await ref.current!.processDroppedFilePaths!(['/tmp/report 1.pdf']); });
  act(() => ref.current!.setImages([{ id: 'a', file: photo(), preview: 'data:image/png;base64,YWJj' }]));
  const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
  const draft = ta.value;
  await act(async () => { fireEvent.keyDown(ta, { key: 'Enter' }); });
  expect(onSend).toHaveBeenCalledOnce();
  expect(ta.value).toBe(draft);
  expect(ref.current!.getImages()).toHaveLength(1);
  expect(container.querySelector('[data-mention-kind="file"]')).toBeTruthy();
  const end = draft.lastIndexOf('"') + 1;
  ta.setSelectionRange(end, end);
  fireEvent.keyDown(ta, { key: 'Backspace' });
  expect(fileServiceMocks.deleteFile).toHaveBeenCalledWith({ path, permanent: true });
});

it('still imports images as files outside review', async () => {
  const { ref } = renderComposer();
  await act(() => ref.current!.processDroppedFiles([photo()]));
  expect(fileServiceMocks.importFiles).toHaveBeenCalled();
  expect(ref.current!.getImages()).toEqual([]);
});

it('reports initial, replaced and removed images and file references only', () => {
  const signature = vi.fn();
  const { ref } = renderComposer({ onAttachmentSignatureChange: signature });
  expect(signature).toHaveBeenCalledOnce();
  for (const id of ['a', 'b']) {
    act(() => ref.current!.setImages([{ id, file: photo(), preview: 'data:image/png;base64,YWJj' }]));
    expect(signature).toHaveBeenLastCalledWith(expect.stringContaining('"' + id + '"'));
  }
  act(() => ref.current!.setImages([]));
  expect(signature).toHaveBeenLastCalledWith('[[],null]');
  for (const text of ['@"a b"', '@c', '', 'plain']) act(() => ref.current!.setValue(text));
  expect(signature).toHaveBeenCalledTimes(7);
  expect(signature).toHaveBeenLastCalledWith('[[],null]');
});
it('keeps multiple dropped paths as ordered review images', async () => {
  const onSend = vi.fn(async () => false);
  const { ref } = renderComposer({ peerReviewActive: true, sessionId: 'session', onSend });
  await act(async () => { await ref.current!.processDroppedFilePaths!(['a.png', 'b.png']); });
  await act(async () => { fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }); });
  expect(onSend).toHaveBeenCalledWith('', [
    expect.objectContaining({ relativePath: 'session/a.png' }),
    expect.objectContaining({ relativePath: 'session/b.png' }),
  ], undefined, undefined, expect.any(Function));
});
