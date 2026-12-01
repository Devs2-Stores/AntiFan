import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  List,
  ListItem,
  RelativeTime,
  Row,
  Select,
  Separator,
  Spinner,
  Stack,
  Switch,
  Text,
  atom,
  on,
  plugin,
  read,
  set,
  settings,
  type PanelContext,
} from 'orca';
import type { WebHubStateSnapshot } from './protocol';

const stateAtom = atom<WebHubStateSnapshot | null>('webhub.snapshot', null);
const loadingAtom = atom<boolean>('webhub.loading', true);
const busyAtom = atom<string | null>('webhub.busy', null);
const urlInputAtom = atom<string>('webhub.urlInput', '');
const targetInputAtom = atom<string>('webhub.targetInput', '');
const feedbackAtom = atom<{
  tone: 'accent' | 'success' | 'warning' | 'danger' | 'neutral';
  text: string;
} | null>('webhub.feedback', null);

function syncTargetInputFromState(snapshot: WebHubStateSnapshot): void {
  const current = read(targetInputAtom).trim();
  if (!current && snapshot.matchedProject?.currentOrcaTarget) {
    set(targetInputAtom, snapshot.matchedProject.currentOrcaTarget);
  }
}

export function setup(ctx: PanelContext): void {
  set(stateAtom, null);
  set(loadingAtom, true);
  set(busyAtom, null);
  set(urlInputAtom, '');
  set(targetInputAtom, '');
  set(feedbackAtom, null);

  const loadState = async (refreshTabs = true) => {
    try {
      const nextState = await plugin.request('webhub.getState', { refreshTabs });
      if (ctx.signal.aborted) return;
      set(stateAtom, nextState);
      syncTargetInputFromState(nextState);
      set(loadingAtom, false);
    } catch (err) {
      if (ctx.signal.aborted) return;
      set(loadingAtom, false);
      set(feedbackAtom, {
        tone: 'danger',
        text: err instanceof Error ? err.message : 'Không thể đọc trạng thái AntiFan Web Hub.',
      });
    }
  };

  ctx.subscriptions.push(
    plugin.on('webhub.state', (nextState) => {
      if (ctx.signal.aborted) return;
      set(stateAtom, nextState);
      syncTargetInputFromState(nextState);
      set(loadingAtom, false);
    }),
  );

  ctx.subscriptions.push(
    on('workspace.changed', () => {
      void loadState(true);
    }),
  );

  ctx.subscriptions.push(
    on('agent.status.changed', () => {
      void loadState(false);
    }),
  );

  ctx.subscriptions.push(
    settings.onDidChange(() => {
      void loadState(false);
    }),
  );

  void loadState(true);
}

async function runAction(
  busyLabel: string,
  action: () => Promise<void>,
): Promise<void> {
  set(busyAtom, busyLabel);
  set(feedbackAtom, null);
  try {
    await action();
  } catch (err) {
    set(feedbackAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err),
    });
  } finally {
    set(busyAtom, null);
  }
}

function handleRefresh(): void {
  void runAction('refresh', async () => {
    const nextState = await plugin.request('webhub.getState', { refreshTabs: true });
    set(stateAtom, nextState);
    syncTargetInputFromState(nextState);
  });
}

function handleLaunch(): void {
  void runAction('launch', async () => {
    const res = await plugin.request('webhub.launch', {});
    set(stateAtom, res.state);
    set(feedbackAtom, {
      tone: res.ok ? 'success' : 'danger',
      text: res.message,
    });
  });
}

function handleOpenUrl(rawUrl?: string): void {
  const candidate = (rawUrl ?? read(urlInputAtom)).trim();
  if (!candidate) {
    set(feedbackAtom, {
      tone: 'warning',
      text: 'Vui lòng nhập URL cần mở trên AntiFan Web Hub.',
    });
    return;
  }
  void runAction('openUrl', async () => {
    const res = await plugin.request('webhub.openUrl', { url: candidate, activate: true });
    set(stateAtom, res.state);
    if (res.ok) {
      if (!rawUrl) set(urlInputAtom, '');
      set(feedbackAtom, {
        tone: 'success',
        text: `Đã mở ${res.url ?? candidate} trên AntiFan Web Hub.`,
      });
    } else {
      set(feedbackAtom, {
        tone: 'danger',
        text: res.error ?? 'Không thể mở URL trên AntiFan Web Hub.',
      });
    }
  });
}

function handleSwitchTab(tabId: string): void {
  void runAction('switchTab', async () => {
    const res = await plugin.request('webhub.switchTab', { tabId });
    set(stateAtom, res.state);
    set(feedbackAtom, {
      tone: res.ok ? 'success' : 'danger',
      text: res.ok
        ? `Đã chuyển sang tab ${tabId}.`
        : res.error ?? 'Không thể chuyển tab.',
    });
  });
}

function handleReloadTab(tabId?: string): void {
  void runAction('reloadTab', async () => {
    const res = await plugin.request('webhub.reloadTab', tabId ? { tabId } : {});
    set(stateAtom, res.state);
    set(feedbackAtom, {
      tone: res.ok ? 'success' : 'danger',
      text: res.ok
        ? 'Đã tải lại tab trên AntiFan Web Hub.'
        : res.error ?? 'Không thể tải lại tab.',
    });
  });
}

function handleTogglePicker(): void {
  void runAction('togglePicker', async () => {
    const res = await plugin.request('webhub.togglePicker');
    set(stateAtom, res.state);
    set(feedbackAtom, {
      tone: res.ok ? 'success' : 'danger',
      text: res.ok
        ? res.inspecting
          ? 'Đã bật Element Picker trên AntiFan Web Hub.'
          : 'Đã tắt Element Picker trên AntiFan Web Hub.'
        : res.error ?? 'Không thể bật/tắt Element Picker.',
    });
  });
}

function handleBindTarget(): void {
  const snapshot = read(stateAtom);
  const projectId = snapshot?.matchedProject?.projectId;
  const target = read(targetInputAtom).trim();
  if (!projectId) {
    set(feedbackAtom, {
      tone: 'warning',
      text: 'Chưa xác định được project AntiFan cho workspace hiện tại.',
    });
    return;
  }
  if (!target) {
    set(feedbackAtom, {
      tone: 'warning',
      text: 'Vui lòng chọn agent hoặc nhập mã đích Orca hợp lệ.',
    });
    return;
  }
  void runAction('bindTarget', async () => {
    const res = await plugin.request('webhub.bindOrcaTarget', { projectId, target });
    set(stateAtom, res.state);
    set(feedbackAtom, {
      tone: res.ok ? 'success' : 'danger',
      text: res.ok
        ? res.message ?? `Đã gắn đích '${res.target ?? target}' nhận Element Picker.`
        : res.error ?? 'Không thể gắn đích Orca.',
    });
  });
}

function handleClearTarget(): void {
  const snapshot = read(stateAtom);
  const projectId = snapshot?.matchedProject?.projectId;
  if (!projectId) return;
  void runAction('clearTarget', async () => {
    const res = await plugin.request('webhub.clearOrcaTarget', { projectId });
    set(stateAtom, res.state);
    if (res.ok) {
      set(targetInputAtom, '');
      set(feedbackAtom, {
        tone: 'neutral',
        text: res.message ?? 'Đã gỡ cấu hình đích Orca của project.',
      });
    } else {
      set(feedbackAtom, {
        tone: 'danger',
        text: res.error ?? 'Không thể gỡ đích Orca.',
      });
    }
  });
}

function handleToggleEnforce(checked: boolean): void {
  void runAction('toggleEnforce', async () => {
    await settings.set('enforceDefaultBrowser', checked);
    const nextState = await plugin.request('webhub.getState', { refreshTabs: false });
    set(stateAtom, nextState);
    set(feedbackAtom, {
      tone: 'neutral',
      text: checked
        ? 'Đã bật chế độ AntiFan Web Hub làm trình duyệt mặc định.'
        : 'Đã tắt chặn Playwright / trình duyệt nhúng Orca.',
    });
  });
}

function statusBadgeInfo(snapshot: WebHubStateSnapshot): {
  label: string;
  tone: 'success' | 'warning' | 'neutral';
} {
  if (!snapshot.bridge.alive) return { label: 'Ngoại tuyến', tone: 'neutral' };
  if (snapshot.bridge.health === 'degraded') return { label: 'Suy giảm', tone: 'warning' };
  return { label: 'Trực tuyến', tone: 'success' };
}

export default function AntiFanWebHubPanel() {
  const loading = read(loadingAtom);
  const snapshot = read(stateAtom);
  const busy = read(busyAtom);
  const urlInput = read(urlInputAtom);
  const targetInput = read(targetInputAtom);
  const feedback = read(feedbackAtom);

  if (loading && !snapshot) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>AntiFan Web Hub</Heading>
          <Badge tone="neutral">Đang tải</Badge>
        </Row>
        <Row gap="sm" align="center">
          <Spinner label="Đang tải trạng thái AntiFan Web Hub" />
          <Text muted size="sm">Đang kết nối với AntiFan Web Hub...</Text>
        </Row>
      </Stack>
    );
  }

  if (!snapshot) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>AntiFan Web Hub</Heading>
          <IconButton icon="refresh" label="Thử tải lại" onPress={handleRefresh} />
        </Row>
        {feedback ? (
          <Callout tone={feedback.tone} title="Lỗi kết nối" icon="error">
            {feedback.text}
          </Callout>
        ) : null}
        <EmptyState
          icon="globe"
          title="Chưa nhận được trạng thái"
          description="Bấm nút làm mới để đồng bộ với worker AntiFan Web Hub."
        />
      </Stack>
    );
  }

  const badge = statusBadgeInfo(snapshot);
  const isBusy = busy !== null;
  const matchedProject = snapshot.matchedProject;

  const agentOptions: Array<{ value: string; label: string }> = [];
  const seenTargetValues = new Set<string>();
  for (const agent of snapshot.agents) {
    const sessionId = typeof agent.sessionId === 'string' ? agent.sessionId.trim() : '';
    const terminalId = typeof agent.terminalId === 'string' ? agent.terminalId.trim() : '';
    const val = sessionId.startsWith('orca_session_id:')
      ? sessionId
      : terminalId || sessionId;
    if (!val || seenTargetValues.has(val)) continue;
    seenTargetValues.add(val);
    const kindLabel = agent.agent ? agent.agent : 'agent';
    const titleLabel = agent.title ? `${agent.title} — ` : '';
    agentOptions.push({
      value: val,
      label: `${titleLabel}${kindLabel} (${agent.state})`,
    });
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Heading level={2}>AntiFan Web Hub</Heading>
          <Badge tone={badge.tone}>{badge.label}</Badge>
        </Row>
        <IconButton
          icon="refresh"
          label="Làm mới trạng thái"
          tooltip="Làm mới Bridge, danh sách tab và project"
          disabled={isBusy}
          onPress={handleRefresh}
        />
      </Row>

      {feedback ? (
        <Callout
          tone={feedback.tone}
          icon={feedback.tone === 'danger' ? 'error' : feedback.tone === 'warning' ? 'warning' : 'info'}
        >
          {feedback.text}
        </Callout>
      ) : null}

      {snapshot.tabsError ? (
        <Callout tone="warning" title="Cảnh báo kết nối Bridge" icon="warning">
          {snapshot.tabsError}
        </Callout>
      ) : null}

      <Card
        title="Trình duyệt Web Hub"
        description={
          snapshot.bridge.alive
            ? 'Đang chạy độc lập bằng Chromium AntiFan và đồng bộ trực tiếp qua MCP.'
            : 'Khởi chạy AntiFan Web Hub ở chế độ thuần trình duyệt (--allow-eval --no-terminal).'
        }
      >
        {snapshot.bridge.alive ? (
          <Stack gap="sm">
            <KeyValue
              label="Thông số Bridge"
              items={[
                {
                  label: 'Địa chỉ',
                  value: `${snapshot.bridge.host ?? '127.0.0.1'}:${snapshot.bridge.port ?? 0}`,
                  code: true,
                },
                {
                  label: 'Chế độ',
                  value: snapshot.bridge.isDev ? 'Dev' : 'Production',
                },
                {
                  label: 'Tab đang mở',
                  value: snapshot.tabs.length,
                },
                {
                  label: 'Element Picker',
                  value: snapshot.bridge.inspecting ? 'Đang bật' : 'Đang tắt',
                  tone: snapshot.bridge.inspecting ? 'accent' : 'neutral',
                },
              ]}
            />
            <Row gap="xs" wrap>
              <Button
                variant="outline"
                size="sm"
                icon="search"
                disabled={isBusy}
                onPress={handleTogglePicker}
              >
                {snapshot.bridge.inspecting ? 'Tắt Element Picker' : 'Bật Element Picker'}
              </Button>
              <Button
                variant="outline"
                size="sm"
                icon="refresh"
                disabled={isBusy || snapshot.tabs.length === 0}
                onPress={() => handleReloadTab(snapshot.bridge.activeTabId ?? undefined)}
              >
                Tải lại tab hiện tại
              </Button>
            </Row>
          </Stack>
        ) : (
          <Stack gap="sm">
            <EmptyState
              icon="globe"
              title="AntiFan Web Hub đang tắt"
              description="Chưa phát hiện Bridge đang chạy trong thư mục dữ liệu hiện tại."
            />
            <Button
              tone="accent"
              icon="play"
              disabled={isBusy}
              onPress={handleLaunch}
            >
              Khởi chạy Web Hub (--no-terminal)
            </Button>
          </Stack>
        )}
      </Card>

      <Card title="Mở URL nhanh" description="Mở trang xem trước hoặc địa chỉ bất kỳ trong AntiFan Web Hub.">
        <Stack gap="sm">
          <Input
            label="URL cần mở"
            labelHidden
            placeholder="https://example.com hoặc localhost:3000"
            value={urlInput}
            disabled={isBusy}
            onChange={(value) => set(urlInputAtom, value)}
            onSubmit={(value) => handleOpenUrl(value)}
          />
          <Row gap="xs" justify="between" align="center" wrap>
            <Button
              tone="accent"
              size="sm"
              icon="open-external"
              disabled={isBusy || !snapshot.bridge.alive}
              onPress={() => handleOpenUrl()}
            >
              Mở trên Web Hub
            </Button>
            {!snapshot.bridge.alive ? (
              <Text size="xs" muted>Cần khởi chạy Web Hub trước khi mở URL.</Text>
            ) : null}
          </Row>
          {snapshot.recentUrls.length > 0 ? (
            <Stack gap="xs">
              <Text size="xs" muted weight="medium">URL gần đây</Text>
              <Row gap="xs" wrap>
                {snapshot.recentUrls.map((recentUrl) => (
                  <Button
                    key={recentUrl}
                    size="xs"
                    variant="ghost"
                    icon="link"
                    disabled={isBusy || !snapshot.bridge.alive}
                    onPress={() => handleOpenUrl(recentUrl)}
                  >
                    {recentUrl}
                  </Button>
                ))}
              </Row>
            </Stack>
          ) : null}
        </Stack>
      </Card>

      {snapshot.bridge.alive ? (
        <Card title="Danh sách Tab" description="Chọn một tab để chuyển tiêu điểm ngay trong AntiFan Web Hub.">
          {snapshot.tabs.length > 0 ? (
            <List label="Các tab đang mở">
              {snapshot.tabs.map((tab) => (
                <ListItem
                  key={tab.id}
                  title={tab.title}
                  description={tab.url}
                  icon="globe"
                  current={tab.active}
                  disabled={isBusy}
                  onPress={() => handleSwitchTab(tab.id)}
                />
              ))}
            </List>
          ) : (
            <EmptyState
              icon="layers"
              title="Chưa có tab nào đang mở"
              description="Nhập URL ở khung phía trên để mở tab đầu tiên."
            />
          )}
        </Card>
      ) : null}

      <Card
        title="Đích nhận Element Picker (Orca Target)"
        description="Gắn session agent Orca để Element Picker từ AntiFan gửi trực tiếp vào agent đang làm việc."
      >
        {matchedProject ? (
          <Stack gap="sm">
            <KeyValue
              items={[
                { label: 'Project AntiFan', value: matchedProject.capsuleName },
                {
                  label: 'Cách khớp',
                  value: matchedProject.matchedVia === 'worktree' ? 'Git worktree' : 'Workspace path',
                },
                {
                  label: 'Đích hiện tại',
                  value: matchedProject.currentOrcaTarget ?? 'Chưa gắn',
                  code: Boolean(matchedProject.currentOrcaTarget),
                  tone: matchedProject.currentOrcaTarget ? 'success' : 'neutral',
                },
              ]}
            />
            {agentOptions.length > 0 ? (
              <Select
                label="Chọn agent trong workspace"
                placeholder="Chọn agent đang chạy..."
                options={agentOptions}
                value={agentOptions.some((o) => o.value === targetInput) ? targetInput : undefined}
                disabled={isBusy}
                onChange={(val) => set(targetInputAtom, val)}
              />
            ) : (
              <Text size="xs" muted>Chưa phát hiện agent đang chạy trong workspace này — có thể nhập tay mã đích bên dưới.</Text>
            )}
            <Input
              label="Mã đích Orca (orcaTarget)"
              placeholder="orca_session_id:... hoặc term_..."
              value={targetInput}
              disabled={isBusy}
              onChange={(val) => set(targetInputAtom, val)}
              onSubmit={handleBindTarget}
            />
            <Row gap="xs" wrap>
              <Button
                tone="accent"
                size="sm"
                icon="link"
                disabled={isBusy}
                onPress={handleBindTarget}
              >
                Gắn đích Picker
              </Button>
              {matchedProject.currentOrcaTarget ? (
                <Button
                  variant="outline"
                  tone="danger"
                  size="sm"
                  icon="close"
                  disabled={isBusy}
                  onPress={handleClearTarget}
                >
                  Gỡ đích
                </Button>
              ) : null}
            </Row>
          </Stack>
        ) : (
          <Callout tone="neutral" title="Chưa khớp project AntiFan" icon="info">
            {snapshot.workspace.path
              ? `Workspace '${snapshot.workspace.path}' chưa có capsule khớp trong workspace-capsules.json.`
              : 'Hãy focus vào một workspace local trong Orca để đối chiếu project AntiFan.'}
          </Callout>
        )}
      </Card>

      <Separator />

      <Stack gap="xs">
        <Switch
          label="Dùng AntiFan Web Hub làm trình duyệt mặc định"
          checked={snapshot.settings.enforceDefaultBrowser}
          disabled={isBusy}
          onChange={handleToggleEnforce}
        />
        <Row justify="between" align="center" wrap>
          <Text size="xs" muted>
            Phiên mở khóa dự phòng: {snapshot.unlockedSessionsCount}
          </Text>
          <Text size="xs" muted>
            Cập nhật <RelativeTime at={snapshot.updatedAt} format="short" muted />
          </Text>
        </Row>
      </Stack>
    </Stack>
  );
}
