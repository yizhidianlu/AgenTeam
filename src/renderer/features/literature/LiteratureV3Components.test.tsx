import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';

import {
  LiteratureBatchProgressCard,
  findForbiddenLiteratureTerms,
} from './index';
import type { LiteratureJobRecord, LiteratureLedgerEntry } from '../../../shared/literatureV2';
import type { LiteratureAccessState, LiteratureZoteroStatus } from '../../../shared/literatureV3';

const COMPLIANCE_FORBIDDEN_PATTERNS = [
  /绕过/,
  /破解/,
  /打码/,
  /自动过人机验证/,
  /跳过\s*CAPTCHA/i,
  /bypass\s*captcha/i,
];

function expectCompliantText(container: HTMLElement): void {
  const text = container.textContent ?? '';
  expect(findForbiddenLiteratureTerms(text)).toEqual([]);
  for (const pattern of COMPLIANCE_FORBIDDEN_PATTERNS) {
    expect(text).not.toMatch(pattern);
  }
}

function makeBaseJob(items: LiteratureJobRecord['items'], status: LiteratureJobRecord['status'] = 'completed'): LiteratureJobRecord {
  return {
    jobId: 'job-v3-1',
    kind: 'batch',
    origin: 'user_specified',
    workspaceDir: 'C:/ws',
    papersDir: 'C:/ws/papers',
    status,
    requiresConfirmation: false,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    items,
  };
}

describe('Literature v3 Stage C — 8+1 Access States & Handoff Card', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('retries only the selected paper in a rate-limited waiting batch', () => {
    const job = makeBaseJob(['one', 'two'].map(itemId => ({
      itemId, rawQuery: itemId, status: 'rate_limited', updatedAt: '',
    })), 'waiting_user');
    const resume = vi.fn();
    render(<LiteratureBatchProgressCard job={job} onResumeRateLimited={resume} />);
    expect(resume).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('literature-resume-rate-limited-two'));
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(job.items[1]);
  });

  it.each([
    ['zh-CN', '工作区不可用', '暂未获取全文'],
    ['en-US', 'Workspace unavailable', 'Full text unavailable'],
  ])('localizes legacy failures in %s without replaying stored text', async (lang, reason, fallback) => {
    await i18n.changeLanguage(lang);
    const job = makeBaseJob([{
      itemId: 'ws', rawQuery: 'paper', status: 'failed', updatedAt: '',
      failureCode: 'workspace_unavailable', failureMessage: '稍后自动继续',
    }, {
      itemId: 'old', rawQuery: 'legacy', status: 'failed', updatedAt: '',
      failureMessage: '登录后自动继续',
    }]);
    const { container } = render(<LiteratureBatchProgressCard job={job} />);
    expect(container).toHaveTextContent(reason);
    expect(container).toHaveTextContent(fallback);
    expect(container).not.toHaveTextContent(/workspace_unavailable|自动继续/);
  });

  it('handles unknown failure codes from older jobs', () => {
    const job = makeBaseJob([{
      itemId: 'old', rawQuery: 'legacy', status: 'failed', updatedAt: '',
      failureCode: 'obsolete_code' as LiteratureJobRecord['items'][number]['failureCode'],
    }]);
    const { container } = render(<LiteratureBatchProgressCard job={job} />);
    expect(container).toHaveTextContent('暂未获取全文');
    expect(container).not.toHaveTextContent('obsolete_code');
  });

  it('claims a single local file while waiting for institution login', () => {
    const job = makeBaseJob([{
      itemId: 'auth', rawQuery: 'paper', status: 'login_needed', updatedAt: '',
      accessState: 'AUTH_REQUIRED',
    }], 'waiting_user');
    const claim = vi.fn();
    render(<LiteratureBatchProgressCard job={job} onClaimLocalFile={claim} />);
    fireEvent.click(screen.getByText('展开篇目'));
    fireEvent.click(screen.getByRole('button', { name: '认领本地文件' }));
    fireEvent.change(screen.getByTestId('literature-claim-path-input-auth'), {
      target: { value: 'C:/papers/one.pdf' },
    });
    fireEvent.click(screen.getByTestId('literature-claim-submit-auth'));
    expect(claim).toHaveBeenCalledWith(job.items[0], 'C:/papers/one.pdf');
  });

  it('renders all 9 access states with user-friendly Chinese copy and zero forbidden/non-compliant terms', () => {
    const states: LiteratureAccessState[] = [
      'AUTH_REQUIRED',
      'AUTH_EXPIRED',
      'NOT_ENTITLED',
      'READ_ONLY',
      'CHALLENGE_REQUIRED',
      'POLICY_RESTRICTED',
      'RATE_LIMITED',
      'VERIFIED',
      'NEEDS_REVIEW',
    ];
    const job = makeBaseJob(
      states.map((accessState, idx) => ({
        itemId: `st-${idx}`,
        rawQuery: `10.1000/st-${idx}`,
        title: `Paper ${accessState}`,
        status:
          accessState === 'VERIFIED'
            ? 'completed'
            : accessState === 'AUTH_REQUIRED' || accessState === 'AUTH_EXPIRED'
              ? 'login_needed'
              : accessState === 'RATE_LIMITED'
                ? 'rate_limited'
                : 'failed',
        accessState,
        failureMessage: accessState === 'RATE_LIMITED' ? '稍后自动继续' : undefined,
        quarantinePath:
          accessState === 'NEEDS_REVIEW' ? 'C:/ws/papers/_quarantine/scan-uncertain.pdf' : undefined,
        landingUrl: `https://publisher.example/paper-${idx}`,
        updatedAt: '2026-12-28T00:00:00.000Z',
      })),
      'completed',
    );

    const { container } = render(
      <LiteratureBatchProgressCard
        job={job}
        onOpenSchoolLogin={vi.fn()}
        onOpenExternalItem={vi.fn()}
        onClaimLocalFile={vi.fn()}
        onIssueAction={vi.fn()}
      />,
    );

    expect(screen.getByTestId('literature-access-state-AUTH_REQUIRED')).toHaveTextContent('需要学校登录');
    expect(screen.getByTestId('literature-access-state-AUTH_EXPIRED')).toHaveTextContent('登录已过期');
    expect(screen.getByTestId('literature-access-state-NOT_ENTITLED')).toHaveTextContent('本校未订购');
    expect(screen.getByTestId('literature-access-state-READ_ONLY')).toHaveTextContent('仅可在线阅读');
    expect(screen.getByTestId('literature-access-state-CHALLENGE_REQUIRED')).toHaveTextContent('遇到站点人机验证');
    expect(screen.getByTestId('literature-access-state-POLICY_RESTRICTED')).toHaveTextContent('受平台批量下载政策限制');
    expect(screen.getByTestId('literature-access-state-RATE_LIMITED')).toHaveTextContent('触发限流');
    expect(container).not.toHaveTextContent('自动继续');
    expect(screen.getByTestId('literature-access-state-NEEDS_REVIEW')).toHaveTextContent('文件校验证据不足');

    // NEEDS_REVIEW quarantine basename shown without leaking "_quarantine"
    expect(container.textContent).toContain('scan-uncertain.pdf');
    expectCompliantText(container);
  });

  it('supports CHALLENGE_REQUIRED & POLICY_RESTRICTED external browser handoff and local file claim (200 & 422 quarantine)', async () => {
    const onOpenExternalItem = vi.fn();
    const onClaimLocalFile = vi
      .fn()
      .mockResolvedValueOnce({
        success: false,
        status: 422,
        failureCode: 'content_mismatch',
        quarantinePath: 'C:/ws/papers/_quarantine/bad-file.pdf',
        error: 'DOI mismatch detected',
      })
      .mockResolvedValueOnce({
        success: true,
        status: 200,
      });

    const job = makeBaseJob(
      [
        {
          itemId: 'cf-1',
          rawQuery: '10.1000/cf',
          title: 'Cloudflare Paper',
          status: 'failed',
          accessState: 'CHALLENGE_REQUIRED',
          landingUrl: 'https://cf.example/article/1',
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
        {
          itemId: 'cnki-1',
          rawQuery: 'CNKI:123',
          title: '知网中文论文',
          status: 'failed',
          accessState: 'POLICY_RESTRICTED',
          landingUrl: 'https://kns.cnki.net/kcms/detail/1',
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
      'completed',
    );

    const { container } = render(
      <LiteratureBatchProgressCard
        job={job}
        onOpenExternalItem={onOpenExternalItem}
        onClaimLocalFile={onClaimLocalFile}
      />,
    );

    // Open in system browser
    const openBtns = screen.getAllByRole('button', { name: '用系统浏览器打开' });
    expect(openBtns).toHaveLength(2);
    fireEvent.click(openBtns[0]);
    expect(onOpenExternalItem).toHaveBeenCalledWith(job.items[0]);

    // Open local file claim panel for cf-1
    const claimBtns = screen.getAllByRole('button', { name: '认领本地文件' });
    fireEvent.click(claimBtns[0]);

    const pathInput = screen.getByTestId('literature-claim-path-input-cf-1');
    fireEvent.change(pathInput, { target: { value: 'C:/Downloads/wrong.pdf' } });
    fireEvent.click(screen.getByTestId('literature-claim-submit-cf-1'));

    // 422 quarantine error MUST be displayed (never treated as success)
    await waitFor(() => {
      expect(screen.getByTestId('literature-claim-feedback-cf-1')).toHaveTextContent('DOI mismatch detected');
    });
    expect(screen.getByTestId('literature-claim-feedback-cf-1')).toHaveTextContent('bad-file.pdf');
    expectCompliantText(container);

    // Retry with valid file -> 200 success
    fireEvent.change(pathInput, { target: { value: 'C:/Downloads/correct.pdf' } });
    fireEvent.click(screen.getByTestId('literature-claim-submit-cf-1'));
    await waitFor(() => {
      expect(onClaimLocalFile).toHaveBeenCalledWith(job.items[0], 'C:/Downloads/correct.pdf');
    });
    expect(screen.getByTestId('literature-claim-feedback-cf-1')).toHaveTextContent('已认领并校验入库');
  });

  it('displays retraction/correction alerts, supplements & arXiv source counts, one-click retry missing, and Zotero/KB actions', () => {
    const onRetryMissing = vi.fn();
    const onSaveToZotero = vi.fn();
    const onAddToKnowledgeBase = vi.fn();

    const job = makeBaseJob(
      [
        {
          itemId: 'ok-1',
          rawQuery: '10.1000/ok1',
          doi: '10.1000/ok1',
          bibKey: 'ok1',
          title: 'Verified Paper with Supplements',
          status: 'completed',
          accessState: 'VERIFIED',
          supplementsCount: 2,
          arxivId: '2401.00001',
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
        {
          itemId: 'ok-2',
          rawQuery: '10.1000/ret1',
          doi: '10.1000/ret1',
          bibKey: 'ret1',
          title: 'Retracted Study',
          status: 'completed',
          accessState: 'VERIFIED',
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
        {
          itemId: 'miss-1',
          rawQuery: '10.1000/miss1',
          title: 'Missing Paper',
          status: 'failed',
          failureCode: 'network_offline',
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
      'completed',
    );

    const ledgerEntries: LiteratureLedgerEntry[] = [
      {
        bibKey: 'ok1',
        title: 'Verified Paper with Supplements',
        year: 2024,
        journal: 'Nature',
        authors: ['Alice'],
        doi: '10.1000/ok1',
        pmid: '',
        pmcid: '',
        arxivId: '2401.00001',
        sha256: 'aaa',
        localPdfPath: 'C:/ws/papers/ok1.pdf',
        localMdPath: '',
        localSourcePath: 'C:/ws/papers/ok1.pdf',
        sourceTier: 'oa',
        sourceName: 'arXiv',
        landingUrl: '',
        bibtex: '@article{ok1}',
        updatedAt: '2026-12-28T00:00:00.000Z',
        supplements: [
          {
            fileName: '2401.00001_source.tar.gz',
            relativePath: 'ok1/supplements/2401.00001_source.tar.gz',
            sha256: 's1',
            sizeBytes: 100,
            sourceUrl: 'https://arxiv.org/e-print/2401.00001',
            addedAt: '2026-12-28T00:00:00.000Z',
          },
          {
            fileName: 'supp2.xlsx',
            relativePath: 'ok1/supplements/supp2.xlsx',
            sha256: 's2',
            sizeBytes: 200,
            addedAt: '2026-12-28T00:00:00.000Z',
          },
        ],
        retractionAlert: {
          isRetracted: false,
          hasCorrection: true,
          updateTypes: ['correction'],
          notices: [{ type: 'correction', label: 'Author Correction' }],
        },
      },
      {
        bibKey: 'ret1',
        title: 'Retracted Study',
        year: 2023,
        journal: 'Science',
        authors: ['Bob'],
        doi: '10.1000/ret1',
        pmid: '',
        pmcid: '',
        arxivId: '',
        sha256: 'bbb',
        localPdfPath: 'C:/ws/papers/ret1.pdf',
        localMdPath: '',
        localSourcePath: '',
        sourceTier: 'oa',
        sourceName: 'Crossref',
        landingUrl: '',
        bibtex: '@article{ret1}',
        updatedAt: '2026-12-28T00:00:00.000Z',
        retractionAlert: {
          isRetracted: true,
          hasCorrection: false,
          updateTypes: ['retraction'],
          notices: [{ type: 'retraction', label: 'Retraction Notice' }],
        },
      },
    ];

    const zoteroOffline: LiteratureZoteroStatus = {
      running: false,
      connectorAvailable: false,
      localApiEnabled: false,
    };
    const zoteroOnline: LiteratureZoteroStatus = {
      running: true,
      connectorAvailable: true,
      localApiEnabled: true,
      version: '7.0.10',
    };

    const { container, rerender } = render(
      <LiteratureBatchProgressCard
        job={job}
        ledgerEntries={ledgerEntries}
        zoteroStatus={zoteroOffline}
        onRetryMissing={onRetryMissing}
        onSaveToZotero={onSaveToZotero}
        onAddToKnowledgeBase={onAddToKnowledgeBase}
      />,
    );

    // Supplements & arXiv source badges
    expect(screen.getByTestId('literature-supplements-badge')).toHaveTextContent('补充材料 2 份');
    expect(screen.getByTestId('literature-arxiv-source-badge')).toHaveTextContent('arXiv 源码 1 份');

    // Retraction & correction alerts
    expect(screen.getByTestId('literature-retraction-banner')).toHaveTextContent('撤稿警示');
    expect(screen.getByTestId('literature-retraction-banner')).toHaveTextContent('Retracted Study');
    expect(screen.getByTestId('literature-correction-banner')).toHaveTextContent('更正提示');

    // Retry missing button
    fireEvent.click(screen.getByTestId('literature-retry-missing-btn'));
    expect(onRetryMissing).toHaveBeenCalledTimes(1);

    // Zotero button disabled when offline
    const zoteroBtnOffline = screen.getByTestId('literature-zotero-push-btn');
    expect(zoteroBtnOffline).toBeDisabled();

    // Zotero button enabled when online
    rerender(
      <LiteratureBatchProgressCard
        job={job}
        ledgerEntries={ledgerEntries}
        zoteroStatus={zoteroOnline}
        onRetryMissing={onRetryMissing}
        onSaveToZotero={onSaveToZotero}
        onAddToKnowledgeBase={onAddToKnowledgeBase}
      />,
    );
    const zoteroBtnOnline = screen.getByTestId('literature-zotero-push-btn');
    expect(zoteroBtnOnline).toBeEnabled();
    fireEvent.click(zoteroBtnOnline);
    expect(onSaveToZotero).toHaveBeenCalledTimes(1);

    expectCompliantText(container);
  });

  it('surfaces open-login 503 kernel unavailable notice cleanly', () => {
    const job = makeBaseJob(
      [
        {
          itemId: 'auth-1',
          rawQuery: '10.1000/auth1',
          title: 'Auth Expired Paper',
          status: 'login_needed',
          accessState: 'AUTH_EXPIRED',
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
      'waiting_user',
    );

    const { container } = render(
      <LiteratureBatchProgressCard
        job={job}
        loginNotice="未检测到可用浏览器内核，请安装 Chrome 或 Edge，或在设置中切换受管内核。"
        onOpenSchoolLogin={vi.fn()}
        onRecheckLogin={vi.fn()}
      />,
    );

    expect(screen.getByTestId('literature-login-notice')).toHaveTextContent('未检测到可用浏览器内核');
    expectCompliantText(container);
  });

  it('P1-2: does NOT count non-arXiv completed papers with localSourcePath as arXiv sources', () => {
    const job = makeBaseJob([
      {
        itemId: 'pub-1',
        rawQuery: '10.1016/j.cell.2024.01',
        doi: '10.1016/j.cell.2024.01',
        bibKey: 'cell2024',
        title: 'Elsevier Paper',
        status: 'completed',
        updatedAt: '2026-12-28T00:00:00.000Z',
      },
    ]);
    const ledgerEntries: LiteratureLedgerEntry[] = [
      {
        bibKey: 'cell2024',
        title: 'Elsevier Paper',
        year: 2024,
        journal: 'Cell',
        authors: ['Alice'],
        doi: '10.1016/j.cell.2024.01',
        pmid: '',
        pmcid: '',
        arxivId: '',
        sha256: 'abc',
        localPdfPath: 'C:/ws/papers/cell2024.pdf',
        localMdPath: '',
        localSourcePath: 'C:/ws/papers/cell2024.pdf',
        sourceTier: 'manual_claim',
        sourceName: 'Local PDF Claim',
        landingUrl: '',
        bibtex: '',
        updatedAt: '2026-12-28T00:00:00.000Z',
      },
    ];

    render(<LiteratureBatchProgressCard job={job} ledgerEntries={ledgerEntries} />);
    expect(screen.queryByTestId('literature-arxiv-source-badge')).not.toBeInTheDocument();
  });

  it('P1-7 & P1-3: maps legacy-only fields (without accessState) to 9-state badges and routes RATE_LIMITED retry to onResumeRateLimited', () => {
    const onResumeRateLimited = vi.fn();
    const onRecheckLogin = vi.fn();
    const job = makeBaseJob([
      {
        itemId: 'leg-auth',
        rawQuery: 'q1',
        title: 'Legacy Login Paper',
        status: 'login_needed',
        updatedAt: '',
      },
      {
        itemId: 'leg-rate',
        rawQuery: 'q2',
        title: 'Legacy Rate Paper',
        status: 'rate_limited',
        retryAfterIso: '2026-12-28T15:00:00Z',
        updatedAt: '',
      },
      {
        itemId: 'leg-unsub',
        rawQuery: 'q3',
        title: 'Legacy Unsubscribed Paper',
        status: 'failed',
        failureCode: 'institution_not_subscribed',
        updatedAt: '',
      },
      {
        itemId: 'leg-mismatch',
        rawQuery: 'q4',
        title: 'Legacy Mismatch Paper',
        status: 'failed',
        failureCode: 'content_mismatch',
        verificationStatus: 'mismatch',
        updatedAt: '',
      },
    ]);

    render(
      <LiteratureBatchProgressCard
        job={job}
        onOpenSchoolLogin={vi.fn()}
        onRecheckLogin={onRecheckLogin}
        onResumeRateLimited={onResumeRateLimited}
        onIssueAction={vi.fn()}
      />,
    );

    expect(screen.getByTestId('literature-access-state-AUTH_REQUIRED')).toBeInTheDocument();
    expect(screen.getByTestId('literature-access-state-RATE_LIMITED')).toBeInTheDocument();
    expect(screen.getByTestId('literature-access-state-NOT_ENTITLED')).toBeInTheDocument();
    expect(screen.getByTestId('literature-access-state-NEEDS_REVIEW')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('literature-resume-rate-limited-leg-rate'));
    expect(onResumeRateLimited).toHaveBeenCalledWith(job.items[1]);
    expect(onRecheckLogin).not.toHaveBeenCalled();
  });

  it('P2-3: treats thrown error and undefined return from onClaimLocalFile as failure feedback (never success)', async () => {
    const onClaimLocalFile = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce(undefined);

    const job = makeBaseJob([
      {
        itemId: 'cf-err',
        rawQuery: '10.1000/cf-err',
        title: 'Challenge Paper',
        status: 'failed',
        accessState: 'CHALLENGE_REQUIRED',
        updatedAt: '',
      },
    ]);

    render(
      <LiteratureBatchProgressCard
        job={job}
        onClaimLocalFile={onClaimLocalFile}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '认领本地文件' }));
    const input = screen.getByTestId('literature-claim-path-input-cf-err');
    fireEvent.change(input, { target: { value: 'C:/Downloads/a.pdf' } });
    fireEvent.click(screen.getByTestId('literature-claim-submit-cf-err'));

    await waitFor(() => {
      expect(screen.getByTestId('literature-claim-feedback-cf-err')).toHaveTextContent('Network down');
    });

    fireEvent.click(screen.getByTestId('literature-claim-submit-cf-err'));
    await waitFor(() => {
      expect(screen.getByTestId('literature-claim-feedback-cf-err')).not.toHaveTextContent('已认领并校验入库');
    });
  });

  it('B1, B2, B4, B5, N2: wraps narrow badges, uses --error/--error-bg for retraction, exposes collapsible VERIFIED list, renders waiting_user handoffs, isolates unconfirmed items, and singularizes en-US counts', async () => {
    // 1) Completed card with VERIFIED + unconfirmed (B5) + retraction (B2) + n=1 singularization (N2)
    const completedJob = makeBaseJob(
      [
        {
          itemId: 'v1',
          rawQuery: '10.1000/v1',
          doi: '10.1000/v1',
          bibKey: 'v1',
          arxivId: '2401.00002',
          title: 'Verified Paper',
          status: 'completed',
          accessState: 'VERIFIED',
          supplementsCount: 1,
          updatedAt: '',
        },
        {
          itemId: 'u1',
          rawQuery: '10.1000/u1',
          title: 'Scanned Unconfirmed Paper',
          status: 'completed',
          verificationStatus: 'unconfirmed',
          reviewRequired: true,
          updatedAt: '',
        },
        {
          itemId: 'p1',
          rawQuery: '10.1000/p1',
          title: 'Long Policy Paper',
          status: 'failed',
          accessState: 'POLICY_RESTRICTED',
          updatedAt: '',
        },
      ],
      'completed',
    );
    const ledgerEntries: LiteratureLedgerEntry[] = [
      {
        bibKey: 'v1',
        title: 'Verified Paper',
        year: 2024,
        journal: 'Nature',
        authors: ['Alice'],
        doi: '10.1000/v1',
        pmid: '',
        pmcid: '',
        arxivId: '2401.00002',
        sha256: 'a',
        localPdfPath: 'C:/ws/papers/v1.pdf',
        localMdPath: '',
        localSourcePath: 'C:/ws/papers/v1.pdf',
        sourceTier: 'oa',
        sourceName: 'arXiv',
        landingUrl: '',
        bibtex: '',
        updatedAt: '',
        supplements: [
          {
            fileName: '2401.00002_source.tar.gz',
            relativePath: 'v1/supplements/2401.00002_source.tar.gz',
            sha256: 's',
            sizeBytes: 100,
            sourceUrl: 'https://arxiv.org/e-print/2401.00002',
            addedAt: '',
          },
        ],
        retractionAlert: {
          isRetracted: true,
          hasCorrection: false,
          updateTypes: ['retraction'],
          notices: [{ type: 'retraction' }],
        },
      },
    ];

    await i18n.changeLanguage('en-US');
    let unmountFirst: (() => void) | undefined;
    try {
      const { container, unmount } = render(
        <LiteratureBatchProgressCard
          job={completedJob}
          ledgerEntries={ledgerEntries}
          onOpenExternalItem={vi.fn()}
          onClaimLocalFile={vi.fn()}
        />,
      );
      unmountFirst = unmount;

      // B5: unconfirmed item is NOT counted in verified saved count (only 1 saved, not 2)
      expect(screen.getByText('1 saved')).toBeInTheDocument();
      expect(screen.getByTestId('literature-access-state-NEEDS_REVIEW')).toBeInTheDocument();
      expect(container.textContent).not.toContain('No legal free full text');

      // N2: n=1 singularization in en-US
      expect(screen.getByTestId('literature-supplements-badge')).toHaveTextContent('1 supplement');
      expect(screen.getByTestId('literature-arxiv-source-badge')).toHaveTextContent('1 arXiv source');

      // B2: Retraction banner uses --error / --error-bg instead of nonexistent --danger
      const retractionBanner = screen.getByTestId('literature-retraction-banner');
      expect(retractionBanner.className).toContain('var(--error)');
      expect(retractionBanner.className).toContain('var(--error-bg)');
      expect(retractionBanner.className).not.toContain('--danger');

      // B1: POLICY_RESTRICTED badge allows wrapping (no shrink-0, has max-w-full & break-words)
      const policyBadge = screen.getByTestId('literature-access-state-POLICY_RESTRICTED');
      expect(policyBadge.className).not.toContain('shrink-0');
      expect(policyBadge.className).toContain('max-w-full');
      expect(policyBadge.className).toContain('break-words');

      // B4-1: VERIFIED badge reachable via collapsible saved-papers toggle
      fireEvent.click(screen.getByTestId('literature-verified-list-toggle'));
      expect(screen.getByTestId('literature-access-state-VERIFIED')).toHaveTextContent(
        'Verified and archived',
      );
    } finally {
      unmountFirst?.();
      await i18n.changeLanguage('zh-CN');
    }

    // 2) B4-2: waiting_user batch with mixed login_needed + CHALLENGE_REQUIRED renders per-item handoff
    const waitingMixedJob = makeBaseJob(
      [
        { itemId: 'l1', rawQuery: 'q1', title: 'School Paper', status: 'login_needed', updatedAt: '' },
        {
          itemId: 'c1',
          rawQuery: 'q2',
          title: 'Cloudflare Blocked Paper',
          status: 'failed',
          accessState: 'CHALLENGE_REQUIRED',
          landingUrl: 'https://cf.example/2',
          updatedAt: '',
        },
      ],
      'waiting_user',
    );
    render(
      <LiteratureBatchProgressCard
        job={waitingMixedJob}
        onOpenSchoolLogin={vi.fn()}
        onOpenExternalItem={vi.fn()}
        onClaimLocalFile={vi.fn()}
      />,
    );
    expect(screen.getByTestId('literature-access-state-CHALLENGE_REQUIRED')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '用系统浏览器打开' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '认领本地文件' })).toBeInTheDocument();
  });

  it('r3-B1, r3-B2, r3-N1, r3-N2, P2-17, P2-18: uses ink text + red dot on retraction, gates view_file on archived file, deduplicates retryAfterIso, uses verifiedCount in waiting_user, renders non-handoff failures alongside handoffs, and isolates unconfirmed without reviewRequired', () => {
    // 1) Completed card: retraction banner (r3-B1), failed content_mismatch vs completed unconfirmed (r3-B2 & P2-18), legacy rate_limited dedup (r3-N1)
    const completedJob = makeBaseJob(
      [
        {
          itemId: 'ok1',
          rawQuery: '10.1/ok1',
          doi: '10.1/ok1',
          bibKey: 'ok1',
          title: 'Verified Retracted Paper',
          status: 'completed',
          accessState: 'VERIFIED',
          updatedAt: '',
        },
        {
          itemId: 'unconf-only',
          rawQuery: '10.1/unconf',
          title: 'Unconfirmed Without Flag',
          status: 'completed',
          verificationStatus: 'unconfirmed',
          localPdfPath: 'C:/ws/papers/unconf.pdf',
          updatedAt: '',
        },
        {
          itemId: 'mismatch-failed',
          rawQuery: '10.1/mis',
          title: 'Mismatch Failed Paper',
          status: 'failed',
          failureCode: 'content_mismatch',
          quarantinePath: 'C:/ws/papers/_quarantine/bad.pdf',
          updatedAt: '',
        },
        {
          itemId: 'legacy-rl',
          rawQuery: '10.1/rl',
          title: 'Legacy Rate Paper',
          status: 'rate_limited',
          failureCode: 'publisher_rate_limited',
          retryAfterIso: '2026-12-28T16:45:00Z',
          updatedAt: '',
        },
      ],
      'completed',
    );
    const ledgerEntries: LiteratureLedgerEntry[] = [
      {
        bibKey: 'ok1',
        title: 'Verified Retracted Paper',
        year: 2024,
        journal: 'Nature',
        authors: ['A'],
        doi: '10.1/ok1',
        pmid: '',
        pmcid: '',
        arxivId: '',
        sha256: 'a',
        localPdfPath: 'C:/ws/papers/ok1.pdf',
        localMdPath: '',
        localSourcePath: 'C:/ws/papers/ok1.pdf',
        sourceTier: 'oa',
        sourceName: 'OA',
        landingUrl: '',
        bibtex: '',
        updatedAt: '',
        retractionAlert: {
          isRetracted: true,
          hasCorrection: false,
          updateTypes: ['retraction'],
          notices: [{ type: 'retraction' }],
        },
      },
    ];

    const { unmount } = render(
      <LiteratureBatchProgressCard
        job={completedJob}
        ledgerEntries={ledgerEntries}
        onIssueAction={vi.fn()}
        onClaimLocalFile={vi.fn()}
        onResumeRateLimited={vi.fn()}
      />,
    );

    // r3-B1: retraction banner uses bg-[var(--error-bg)] + red dot + text-[var(--ink)] label (NOT text-[var(--error)])
    const banner = screen.getByTestId('literature-retraction-banner');
    expect(banner.className).toContain('bg-[var(--error-bg)]');
    expect(screen.getByTestId('literature-retraction-dot')).toBeInTheDocument();
    const alertLabel = screen.getByText('撤稿警示');
    expect(alertLabel.className).toContain('text-[var(--ink)]');
    expect(alertLabel.className).not.toContain('text-[var(--error)]');

    // P2-18: unconfirmed without reviewRequired is NOT counted in stored (1 saved, not 2)
    expect(screen.getByText('1 篇已入库')).toBeInTheDocument();

    // r3-B2: completed+unconfirmed with localPdfPath has 查看文件; failed+content_mismatch does NOT
    const unconfRow = screen.getByTestId('literature-issue-row-unconf-only');
    expect(unconfRow.textContent).toContain('查看文件');
    const mismatchRow = screen.getByTestId('literature-issue-row-mismatch-failed');
    expect(mismatchRow.textContent).not.toContain('查看文件');

    // r3-N1: legacy rate_limited retryAfterIso appears exactly ONCE
    const rlRow = screen.getByTestId('literature-issue-row-legacy-rl');
    const matches = (rlRow.textContent ?? '').match(/2026-12-28T16:45:00Z/g) ?? [];
    expect(matches).toHaveLength(1);
    unmount();

    // 2) r3-N2 & P2-17: waiting_user with 1 verified + 1 unconfirmed + login_needed + CHALLENGE_REQUIRED + NOT_ENTITLED
    const waitingJob = makeBaseJob(
      [
        { itemId: 'v1', rawQuery: 'q0', title: 'Done Verified', status: 'completed', accessState: 'VERIFIED', updatedAt: '' },
        { itemId: 'u1', rawQuery: 'q1', title: 'Done Unconfirmed', status: 'completed', verificationStatus: 'unconfirmed', updatedAt: '' },
        { itemId: 'l1', rawQuery: 'q2', title: 'Login Item', status: 'login_needed', updatedAt: '' },
        { itemId: 'c1', rawQuery: 'q3', title: 'Challenge Item', status: 'failed', accessState: 'CHALLENGE_REQUIRED', updatedAt: '' },
        { itemId: 'n1', rawQuery: 'q4', title: 'Unsubscribed Item', status: 'failed', failureCode: 'institution_not_subscribed', updatedAt: '' },
      ],
      'waiting_user',
    );
    render(
      <LiteratureBatchProgressCard
        job={waitingJob}
        onOpenSchoolLogin={vi.fn()}
        onOpenExternalItem={vi.fn()}
        onClaimLocalFile={vi.fn()}
      />,
    );

    // r3-N2: waiting_user header & direct summary show 1 verified (NOT 2)
    expect(screen.getByText(/已完成 1 篇/)).toBeInTheDocument();
    expect(screen.getByText(/1 篇直达论文已核对入库/)).toBeInTheDocument();

    // P2-17: both CHALLENGE_REQUIRED and NOT_ENTITLED are visible (non-handoff failure not suppressed)
    expect(screen.getByTestId('literature-access-state-CHALLENGE_REQUIRED')).toBeInTheDocument();
    expect(screen.getByTestId('literature-access-state-NOT_ENTITLED')).toBeInTheDocument();
    // login_needed is NOT duplicated as a per-item issue row
    expect(screen.queryByTestId('literature-issue-row-l1')).not.toBeInTheDocument();
  });
});
