/**
 * Explicit active settings for legacy unit fixtures.
 *
 * Production never derives these values from the loader config defaults: a
 * missing file is inert. These fixtures intentionally opt in and use the
 * FakeWorkspaceController's stable workspace-test entry.
 */
export function testSettings(root, overrides = {}) {
  return {
    enabled: true,
    mailboxRoot: root,
    defaultWorkspaceId: 'workspace-test',
    defaultWorkspacePath: 'C:/synthetic/workspace-test',
    statusEnabled: true,
    createEnabled: true,
    followupEnabled: true,
    cancelEnabled: true,
    historyEnabled: true,
    answerSummaryMaxChars: 1000,
    approvalForwardEnabled: true,
    approvalTimeoutMs: 500,
    questionForwardEnabled: true,
    questionTimeoutMs: 500,
    ...overrides,
  }
}
