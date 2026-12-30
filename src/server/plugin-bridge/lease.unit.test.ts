import { expect, it, vi, afterEach } from 'vitest';
import { withInboundMediaLease } from './compat-runtime';
import { patchWeixinModule } from './plugin-compat-patches';

// Matched source blocks from @tencent-weixin/openclaw-weixin 2.4.10.
const fixtures = {
  ts: {
    processBlocks:
      'const ctx = weixinMessageToMsgContext(full, deps.accountId, mediaOpts);\nvoid sendWeixinErrorNotice({\nawait replyProgressSender?.finalize();\nif (debug && contextToken) {\n? () =>\n          sendTyping({\nconst mediaDownloadStart = Date.now();\n  const mediaItem = mainMediaItem ?? refMediaItem;\n  if (mediaItem) {\n    const label = refMediaItem ? "ref" : "inbound";\n    const downloaded = await downloadMediaFromItem(mediaItem, {\n      cdnBaseUrl: deps.cdnBaseUrl,\n      saveMedia: deps.channelRuntime.media.saveMediaBuffer,\n      mediaSubdir: getActiveQuoteMediaSubdir(deps.accountId),\n      log: deps.log,\n      errLog: deps.errLog,\n      label,\n    });\n    Object.assign(mediaOpts, downloaded);\n    if (refMediaItem) mediaOpts.referencedMedia = true;\n  }\n  const mediaDownloadMs = Date.now() - mediaDownloadStart;',
    monitorBlocks:
      'const list = resp.msgs ?? [];\nawait processOneMessage(full, {\n          accountId,\n          config,\n          channelRuntime,\n          baseUrl,\n          cdnBaseUrl,\n          token,\n          typingTicket: cachedConfig.typingTicket,\n          log: opts.runtime?.log ?? (() => {}),\n          errLog,\n        });',
    inbound:
      'function bodyFromItemList(itemList?: MessageItem[]): string {\n  if (!itemList?.length) return "";\n  for (const item of itemList) {\n    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {\n      return String(item.text_item.text);\n    }\n    // 语音转文字：如果语音消息有 text 字段，直接使用文字内容\n    if (item.type === MessageItemType.VOICE && item.voice_item?.text) {\n      return item.voice_item.text;\n    }\n    if (isMediaItem(item)) return getMediaLabel(item.type);\n  }\n  return "";\n}\nif (opts?.referencedMedia && ctx.MediaPath) {\n    ctx.MediaPaths = [ctx.MediaPath];\n    ctx.MediaTypes = [ctx.MediaType ?? "application/octet-stream"];\n    delete ctx.MediaPath;\n    delete ctx.MediaType;\n  }\n\n  applyInlineQuoteContext(ctx, msg);',
  },
  js: {
    processBlocks:
      'const ctx = weixinMessageToMsgContext(full, deps.accountId, mediaOpts);\nvoid sendWeixinErrorNotice({\nawait replyProgressSender?.finalize();\nif (debug && contextToken) {\n? () => sendTyping({\nconst mediaDownloadStart = Date.now();\n    const mediaItem = mainMediaItem ?? refMediaItem;\n    if (mediaItem) {\n        const label = refMediaItem ? "ref" : "inbound";\n        const downloaded = await downloadMediaFromItem(mediaItem, {\n            cdnBaseUrl: deps.cdnBaseUrl,\n            saveMedia: deps.channelRuntime.media.saveMediaBuffer,\n            mediaSubdir: getActiveQuoteMediaSubdir(deps.accountId),\n            log: deps.log,\n            errLog: deps.errLog,\n            label,\n        });\n        Object.assign(mediaOpts, downloaded);\n        if (refMediaItem)\n            mediaOpts.referencedMedia = true;\n    }\n    const mediaDownloadMs = Date.now() - mediaDownloadStart;',
    monitorBlocks:
      'const list = resp.msgs ?? [];\nawait processOneMessage(full, {\n                    accountId,\n                    config,\n                    channelRuntime,\n                    baseUrl,\n                    cdnBaseUrl,\n                    token,\n                    typingTicket: cachedConfig.typingTicket,\n                    log: opts.runtime?.log ?? (() => { }),\n                    errLog,\n                });',
    inbound:
      'function bodyFromItemList(itemList) {\n    if (!itemList?.length)\n        return "";\n    for (const item of itemList) {\n        if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {\n            return String(item.text_item.text);\n        }\n        // 语音转文字：如果语音消息有 text 字段，直接使用文字内容\n        if (item.type === MessageItemType.VOICE && item.voice_item?.text) {\n            return item.voice_item.text;\n        }\n        if (isMediaItem(item))\n            return getMediaLabel(item.type);\n    }\n    return "";\n}\nif (opts?.referencedMedia && ctx.MediaPath) {\n        ctx.MediaPaths = [ctx.MediaPath];\n        ctx.MediaTypes = [ctx.MediaType ?? "application/octet-stream"];\n        delete ctx.MediaPath;\n        delete ctx.MediaType;\n    }\n    applyInlineQuoteContext(ctx, msg);',
  },
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

for (const [ext, fixture] of Object.entries(fixtures)) {
  it('patches the entire Weixin 2.4.10 loader sequence: ' + ext, () => {
    const warn = vi.spyOn(console, 'warn');
    const process = patchWeixinModule(fixture.processBlocks, 'processMessage');
    expect(process).toContain('AgenTeamSelfId');
    expect(process).toContain('__agenteamWithInboundMediaLease');
    expect(process).toContain('orderedMediaList');
    const inbound = patchWeixinModule(fixture.inbound, 'inbound');
    expect(inbound).toContain('opts.mediaList.map');
    if (ext === 'js') expect(inbound).not.toContain(': string');
    const monitor = patchWeixinModule(fixture.monitorBlocks, 'monitor');
    expect(monitor).toContain('__agenteamAwaitPluginAdmission');
    expect(monitor).toContain('__agenteamNotifyInboundMediaPending');
    expect(monitor).not.toContain('WithInboundMediaLease');
    expect(warn).not.toHaveBeenCalled();
  });
}

it('keeps one id through heartbeats and logs only anonymous timings', async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'debug').mockImplementation(() => {});
  const notify = vi.fn();
  const secret = 'https://private/file?aeskey=secret&token=1';
  const result = withInboundMediaLease(
    { chatId: secret, senderId: secret, mediaType: secret },
    () => new Promise((resolve) => setTimeout(() => resolve(42), 8100)),
    notify,
  );
  await vi.advanceTimersByTimeAsync(14000);
  expect(await result).toBe(42);
  const events = notify.mock.calls.map(([signal]) => signal);
  expect(events.map((s) => s.event)).toEqual([
    'begin',
    'renew',
    'renew',
    'complete',
  ]);
  expect(new Set(events.map((s) => s.leaseId)).size).toBe(1);
  expect(events.at(-1).downloadMs).toBe(8100);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(
    /https|aeskey|secret|private|token/,
  );
  expect(vi.getTimerCount()).toBe(0);
});

it('waits for begin before posting complete and for complete before returning', async () => {
  vi.useFakeTimers();
  const order: string[] = [];
  const result = withInboundMediaLease({}, async () => 42, async signal => {
    order.push(signal.event + ' sent');
    await new Promise(resolve => setTimeout(resolve, 10));
    order.push(signal.event + ' acknowledged');
  }).then(value => {
    order.push('returned');
    return value;
  });
  await vi.advanceTimersByTimeAsync(20);
  expect(order).toEqual([
    'begin sent', 'begin acknowledged', 'complete sent', 'complete acknowledged', 'returned',
  ]);
  expect(await result).toBe(42);
});

it('stops on failure and preserves the original error even when notifications fail', async () => {
  vi.useFakeTimers();
  const notify = vi.fn(() => {
    throw Error('transport');
  });
  const error = Error('download');
  await expect(
    withInboundMediaLease(
      {},
      async () => {
        throw error;
      },
      notify,
    ),
  ).rejects.toBe(error);
  expect(notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ event: 'failed' }),
  );
  expect(vi.getTimerCount()).toBe(0);
});
