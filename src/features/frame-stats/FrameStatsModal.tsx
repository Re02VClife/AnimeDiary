/**
 * features/frame-stats/FrameStatsModal — 「张数统计」面板
 *
 * 三件事：
 *   1. 看清楚：哪些番有张数（来自 Excel G 列）、平均/最高多少、哪些已经存过检测记录
 *   2. 能启动：一键拉起本机的「张数计数器」（外部程序，路径可配）
 *   3. 能归档：把计数器写出的记录（实时记录 / 整季报告）存进对应番剧，
 *      同时把「张数」写回 Excel —— 走的是 context.handleSaveAnime 那条唯一写表链路
 *
 * 张数不是评分维度：它不进总评、不参与雷达图，只作为「制作」维度的一条旁证。
 */
import React, { useMemo, useState } from 'react';
import {
  Modal, Tabs, Table, Button, Input, Tag, Space, Typography, Empty, message, Spin, Tooltip,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { ReloadOutlined, RocketOutlined, SettingOutlined } from '@ant-design/icons';
import { useAnimeContext } from '../../../context/AnimeContext';
import { CHARACTER_TEMPLATE_ID } from '../../types';
import type { AnimeEntry } from '../../types';
import { animeKeyFor } from '../../../core/music-links';
import {
  frameCountFromRecord, scoreRecordMatch, summarizeCelsPerSecond,
} from '../../../core/frame-stats';
import type { FrameStatRecord } from '../../../core/frame-stats';
import { launchFrameCounter, pickCounterExe, saveFrameStatsConfig, saveFrameStatRecord } from './frame-stats-service';
import { useFrameStats } from './use-frame-stats';
import { fmtCels, fmtCount, fmtDuration, fmtTime, sourceLabel } from './format';
import FrameRecordPicker from './FrameRecordPicker';
import './FrameStats.css';

export interface FrameStatsModalProps {
  open: boolean;
  onClose: () => void;
}

interface AnimeRow {
  anime: AnimeEntry;
  key: string;
  /** 实际用来排序/统计的张数：Excel 里有就用 Excel 的（用户可能手填过） */
  value: number;
  recordCount: number;
  latest?: FrameStatRecord;
}

const FrameStatsModal: React.FC<FrameStatsModalProps> = ({ open, onClose }) => {
  const { state: appState, handleSaveAnime } = useAnimeContext();
  const { animeList } = appState;
  const {
    state, scan, loading, scanLoading, error, refreshState, refreshScan, applyState,
  } = useFrameStats(open);

  const [tab, setTab] = useState<'anime' | 'records'>('anime');
  const [query, setQuery] = useState('');
  const [onlyRecorded, setOnlyRecorded] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [pickerAnime, setPickerAnime] = useState<AnimeEntry | null>(null);

  /**
   * 扫描页「存到匹配番剧」的二次确认。
   * 不用 `Modal.confirm`：静态方法不走 ConfigProvider，深色主题下会弹出一个白框；
   * 这里用受控 Modal，和面板其它弹窗同一套主题。
   */
  const [pendingSave, setPendingSave] = useState<{ record: FrameStatRecord; anime: AnimeEntry } | null>(null);
  const [savingRecord, setSavingRecord] = useState(false);

  // ── 路径设置 ──
  const [configOpen, setConfigOpen] = useState(false);
  const [exePath, setExePath] = useState('');
  const [recordsPath, setRecordsPath] = useState('');
  const [reportsDir, setReportsDir] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);

  const entriesByKey = useMemo(
    () => new Map((state?.entries || []).map((e) => [e.key, e])),
    [state],
  );

  const rows = useMemo<AnimeRow[]>(() => {
    const list = animeList
      .filter((a) => a.templateId !== CHARACTER_TEMPLATE_ID)
      .map((anime) => {
        const key = animeKeyFor(anime);
        const entry = entriesByKey.get(key);
        const latest = entry?.records[0];
        return {
          anime,
          key,
          value: anime.frameCount ?? latest?.celsPerSecond ?? 0,
          recordCount: entry?.records.length ?? 0,
          latest,
        };
      })
      .filter((r) => r.value > 0 || r.recordCount > 0)
      .sort((a, b) => b.value - a.value);
    return list;
  }, [animeList, entriesByKey]);

  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (onlyRecorded && r.recordCount === 0) return false;
      if (q && !r.anime.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rows, query, onlyRecorded]);

  const summary = useMemo(() => summarizeCelsPerSecond(rows.map((r) => r.value)), [rows]);
  const totalCels = useMemo(() => rows.reduce((acc, r) => acc + (r.latest?.cels ?? 0), 0), [rows]);
  const totalDuration = useMemo(() => rows.reduce((acc, r) => acc + (r.latest?.durationSec ?? 0), 0), [rows]);
  const totalRecords = useMemo(() => rows.reduce((acc, r) => acc + r.recordCount, 0), [rows]);

  /** 扫描结果 + 自动匹配到哪部番（只把「可信」的匹配做成可点的） */
  const scannedRows = useMemo(() => {
    return (scan?.records || []).map((record) => {
      let best: { anime: AnimeEntry; score: number } | null = null;
      for (const anime of animeList) {
        if (anime.templateId === CHARACTER_TEMPLATE_ID) continue;
        const score = scoreRecordMatch(record, anime);
        if (score > (best?.score ?? 0)) best = { anime, score };
      }
      const entry = best ? entriesByKey.get(animeKeyFor(best.anime)) : undefined;
      return {
        record,
        best,
        saved: entry?.records.some((r) => r.id === record.id) ?? false,
      };
    });
  }, [scan, animeList, entriesByKey]);

  const discovered = state?.discovered;
  const hasCounter = Boolean(discovered?.exePath);

  // ── 操作 ──

  const handleLaunch = async () => {
    setLaunching(true);
    try {
      const result = await launchFrameCounter();
      if (result.ok) {
        message.success(`已启动张数计数器${result.exePath ? `：${result.exePath}` : ''}`);
      } else {
        message.warning(result.error || '启动失败，请在路径设置里指定程序');
        openConfig();
      }
    } catch (e) {
      message.error('启动失败：' + (e instanceof Error ? e.message : '未知错误'));
      openConfig();
    } finally {
      setLaunching(false);
    }
  };

  function openConfig() {
    setExePath(state?.config.exePath || '');
    setRecordsPath(state?.config.recordsPath || '');
    setReportsDir(state?.config.reportsDir || '');
    setConfigOpen(true);
  }

  const handlePickExe = async () => {
    try {
      const picked = await pickCounterExe();
      if (picked) setExePath(picked);
      else message.info('当前环境没有系统对话框，请直接粘贴程序路径');
    } catch (e) {
      message.info((e instanceof Error ? e.message : '无法打开系统对话框，请直接粘贴路径'));
    }
  };

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    try {
      const next = await saveFrameStatsConfig({ exePath, recordsPath, reportsDir });
      applyState(next);
      setConfigOpen(false);
      await refreshScan();
      message.success('路径设置已保存');
    } catch (e) {
      message.error('保存失败：' + (e instanceof Error ? e.message : '未知错误'));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleAutoDiscover = async () => {
    setSavingConfig(true);
    try {
      const next = await saveFrameStatsConfig({ exePath: '', recordsPath: '', reportsDir: '' });
      applyState(next);
      setExePath('');
      setRecordsPath('');
      setReportsDir('');
      await refreshScan();
      const found = next?.discovered?.exePath;
      if (found) message.success(`已自动找到程序：${found}`);
      else message.warning('没在常见位置找到计数器程序，请手动选择');
    } catch (e) {
      message.error('自动发现失败：' + (e instanceof Error ? e.message : '未知错误'));
    } finally {
      setSavingConfig(false);
    }
  };

  /** 统计面板采用记录：直接写回 Excel */
  const handlePickedCommit = async (record: FrameStatRecord) => {
    const anime = pickerAnime;
    if (!anime) return;
    const fresh = animeList.find((a) => a.id === anime.id) || anime;
    const value = frameCountFromRecord(record);
    if (fresh.frameCount !== value) {
      try {
        await handleSaveAnime({ ...fresh, frameCount: value }, true);
        message.success(`已写回 Excel：《${fresh.title}》张数 ${value}`);
      } catch (e) {
        message.error('写回 Excel 失败：' + (e instanceof Error ? e.message : '未知错误'));
      }
    }
    await refreshState();
  };

  /** 扫描页里「一键存到匹配番剧」：先弹确认，再写记录 + 写回 Excel */
  const handleQuickSave = (record: FrameStatRecord, anime: AnimeEntry) => {
    setPendingSave({ record, anime });
  };

  const confirmQuickSave = async () => {
    if (!pendingSave) return;
    const { record, anime } = pendingSave;
    const value = frameCountFromRecord(record);
    setSavingRecord(true);
    try {
      await saveFrameStatRecord(animeKeyFor(anime), anime.title, record);
      const fresh = animeList.find((a) => a.id === anime.id) || anime;
      if (fresh.frameCount !== value) {
        await handleSaveAnime({ ...fresh, frameCount: value }, true);
      }
      await refreshState();
      message.success(`已保存到《${anime.title}》：张数 ${value} 张/秒`);
      setPendingSave(null);
    } catch (e) {
      message.error('保存失败：' + (e instanceof Error ? e.message : '未知错误'));
    } finally {
      setSavingRecord(false);
    }
  };

  // ── 渲染 ──

  const summaryCards = (
    <div className="frame-stats-cards">
      <div className="frame-stats-card">
        <span className="frame-stats-card-value">{summary.count}</span>
        <span className="frame-stats-card-label">有张数的番剧</span>
      </div>
      <div className="frame-stats-card">
        <span className="frame-stats-card-value">{fmtCels(summary.mean)}</span>
        <span className="frame-stats-card-label">平均张数（张/秒）</span>
      </div>
      <div className="frame-stats-card">
        <span className="frame-stats-card-value">{fmtCels(summary.max)}</span>
        <span className="frame-stats-card-label">最高张数（张/秒）</span>
      </div>
      <div className="frame-stats-card">
        <span className="frame-stats-card-value">{totalRecords}</span>
        <span className="frame-stats-card-label">已归档检测记录</span>
      </div>
    </div>
  );

  const statusLine = (
    <div className="frame-stats-status">
      <Tag color={hasCounter ? 'success' : 'warning'} style={{ marginInlineEnd: 0 }}>
        {hasCounter ? (discovered?.exeSource === 'config' ? '已配置' : '自动发现') : '未找到程序'}
      </Tag>
      <span className="frame-stats-path" title={discovered?.exePath || ''}>
        {discovered?.exePath || '没找到「张数计数器」，点右侧「路径设置」指定 exe'}
      </span>
      <span className="frame-stats-meta">
        实时记录 {scan?.live.count ?? 0} 条 · 整季报告 {scan?.reports.count ?? 0} 份
        {totalCels > 0 ? ` · 合计净张数 ${fmtCount(totalCels)} · ${fmtDuration(totalDuration)}` : ''}
      </span>
    </div>
  );

  const animeColumns: ColumnsType<AnimeRow> = [
    {
      title: '番剧',
      dataIndex: ['anime', 'title'],
      key: 'title',
      ellipsis: true,
      render: (_: unknown, row: AnimeRow) => (
        <span title={row.anime.title} style={{ color: 'var(--text-primary)' }}>{row.anime.title}</span>
      ),
    },
    {
      title: '张数',
      dataIndex: 'value',
      key: 'value',
      width: 96,
      sorter: (a: AnimeRow, b: AnimeRow) => a.value - b.value,
      defaultSortOrder: 'descend' as const,
      render: (value: number) => (
        <span style={{ color: 'var(--brand-primary)', fontWeight: 600 }}>{fmtCels(value)}</span>
      ),
    },
    {
      title: '最近记录',
      key: 'latest',
      width: 210,
      render: (_: unknown, row: AnimeRow) => (row.latest ? (
        <span className="frame-stats-cell-meta" title={`${row.latest.name} · ${row.latest.recordedAt}`}>
          {fmtTime(row.latest.recordedAt)} · 净 {fmtCount(row.latest.cels)} 张 · {fmtDuration(row.latest.durationSec)}
        </span>
      ) : (
        <span className="frame-stats-cell-meta">
          {row.recordCount > 0 ? `${row.recordCount} 条` : '只有 Excel 里的值'}
        </span>
      )),
    },
    {
      title: (
        <Tooltip title="记录条数 / 最近一次检测来源">
          <span>记录</span>
        </Tooltip>
      ),
      key: 'records',
      width: 92,
      render: (_: unknown, row: AnimeRow) => (row.recordCount > 0 ? (
        <Tag color="magenta">{row.recordCount} 条</Tag>
      ) : (
        <span className="frame-stats-cell-meta">—</span>
      )),
    },
    {
      title: '操作',
      key: 'actions',
      width: 96,
      render: (_: unknown, row: AnimeRow) => (
        <Button size="small" onClick={() => setPickerAnime(row.anime)}>保存记录</Button>
      ),
    },
  ];

  const animeTab = (
    <>
      <div className="frame-stats-toolbar">
        <Input
          allowClear
          size="small"
          placeholder="按番名筛选…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ width: 200 }}
        />
        <Button
          size="small"
          type={onlyRecorded ? 'primary' : 'default'}
          onClick={() => setOnlyRecorded(!onlyRecorded)}
        >
          只看已归档
        </Button>
        <span className="frame-stats-toolbar-hint">
          张数来自 Excel 的「张数」列；「保存记录」会把检测记录挂到番上，并写回张数。
        </span>
      </div>
      <Table<AnimeRow>
        size="small"
        rowKey={(row) => row.anime.id}
        columns={animeColumns}
        dataSource={visibleRows}
        loading={loading}
        pagination={{ pageSize: 12, hideOnSinglePage: true, size: 'small' }}
        scroll={{ y: 320 }}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="还没有张数：先启动计数器测一部，或到「检测记录」页导入"
            />
          ),
        }}
      />
    </>
  );

  const recordsTab = (
    <>
      <div className="frame-stats-toolbar">
        <Button
          size="small"
          icon={<ReloadOutlined />}
          loading={scanLoading}
          onClick={() => { void refreshScan().catch(() => undefined); }}
        >
          重新扫描
        </Button>
        <span className="frame-stats-toolbar-hint" title={scan?.live.path}>
          {scan
            ? `实时记录 ${scan.live.count} 条${scan.live.error ? `（${scan.live.error}）` : ''} · `
              + `整季报告 ${scan.reports.count} 份${scan.reports.error ? `（${scan.reports.error}）` : ''}`
            : '还没扫描'}
        </span>
      </div>
      <Spin spinning={scanLoading}>
        {scannedRows.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="没读到检测记录。先点「启动计数器」跑一次并保存记录，再回来重新扫描。"
            style={{ padding: '24px 0' }}
          />
        ) : (
          <div className="frame-record-list">
            {scannedRows.map(({ record, best, saved }) => (
              <div className="frame-record-row" key={record.id}>
                <div className="frame-record-main">
                  <div className="frame-record-title">
                    <span className="frame-record-name">{record.name}</span>
                    <Tag className="frame-tag">{sourceLabel(record.source)}</Tag>
                    {best && best.score >= 0.9 && <Tag color="magenta">《{best.anime.title}》</Tag>}
                    {best && best.score > 0 && best.score < 0.9 && (
                      <Tag color="gold">可能：《{best.anime.title}》</Tag>
                    )}
                    {!best && <Tag>未匹配番剧</Tag>}
                  </div>
                  <div className="frame-record-meta">
                    {fmtTime(record.recordedAt)} · 净 {fmtCount(record.cels)} 张 · {fmtDuration(record.durationSec)}
                    {record.subjectId ? ` · Bangumi ${record.subjectId}` : ''}
                  </div>
                </div>
                <div className="frame-record-value">
                  <span className="frame-record-number">{fmtCels(record.celsPerSecond)}</span>
                  <span className="frame-record-unit">张/秒</span>
                </div>
                <div className="frame-record-actions">
                  {saved ? (
                    <Tag color="green">已归档</Tag>
                  ) : best && best.score >= 0.9 ? (
                    <Button size="small" type="primary" onClick={() => handleQuickSave(record, best.anime)}>
                      存到《{best.anime.title}》
                    </Button>
                  ) : (
                    <Tooltip title="没把握自动对应到哪部番。去「番剧张数」页选那部番再点「保存记录」">
                      <Button size="small" disabled>去番剧页保存</Button>
                    </Tooltip>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Spin>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 10 }}>
        整季报告来自计数器的「番剧缓存离线导入」（kazumi 缓存），目录名带 Bangumi ID，
        所以能直接对上番；实时记录的名字是你自己起的，对不上的要到「番剧张数」页手动挑。
      </Typography.Paragraph>
    </>
  );

  return (
    <>
      <Modal
        title="📊 张数统计"
        open={open}
        onCancel={onClose}
        footer={null}
        width={940}
        destroyOnHidden
        className="frame-stats-modal"
      >
        <div className="frame-stats-head">
          <div className="frame-stats-head-text">
            <div className="frame-stats-title">作画张数（张/秒）</div>
            <div className="frame-stats-sub">
              数据来自本机「张数计数器」（ZSJC）。张数不是评分维度，只做「制作」的旁证。
            </div>
          </div>
          <Space size={6}>
            <Button icon={<RocketOutlined />} type="primary" loading={launching} onClick={() => { void handleLaunch(); }}>
              启动计数器
            </Button>
            <Button icon={<ReloadOutlined />} loading={scanLoading || loading} onClick={() => { void refreshScan().catch(() => undefined); }}>
              重新扫描
            </Button>
            <Button icon={<SettingOutlined />} onClick={openConfig}>路径设置</Button>
          </Space>
        </div>

        {statusLine}
        {error && <div className="frame-stats-error">{error}</div>}
        {summaryCards}

        <Tabs
          activeKey={tab}
          onChange={(k) => setTab(k as 'anime' | 'records')}
          size="small"
          items={[
            { key: 'anime', label: `番剧张数（${rows.length}）`, children: animeTab },
            { key: 'records', label: `检测记录（${scan?.records.length ?? 0}）`, children: recordsTab },
          ]}
        />
      </Modal>

      {/* 归档记录（不在编辑态，采用后直接写表） */}
      <FrameRecordPicker
        open={Boolean(pickerAnime)}
        anime={pickerAnime}
        onClose={() => setPickerAnime(null)}
        onPicked={handlePickedCommit}
        hint="采用后会立刻写回 Excel（自动留快照）；先选中要挂的番剧，再挑一条记录。"
      />

      {/* 路径设置 */}
      <Modal
        title="张数计数器 · 路径设置"
        open={configOpen}
        onCancel={() => setConfigOpen(false)}
        onOk={() => { void handleSaveConfig(); }}
        confirmLoading={savingConfig}
        okText="保存"
        cancelText="取消"
        width={620}
        destroyOnHidden
      >
        <div className="frame-stats-config">
          <label>程序（exe / lnk / bat）</label>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              value={exePath}
              onChange={(e) => setExePath(e.target.value)}
              placeholder="例如 C:\\Users\\你\\PycharmProjects\\ZSJC\\dist\\张数计数器\\张数计数器.exe"
            />
            <Button onClick={() => { void handlePickExe(); }}>选择</Button>
          </Space.Compact>

          <label>实时记录 JSON <span className="frame-stats-optional">（留空 = 自动找）</span></label>
          <Input
            value={recordsPath}
            onChange={(e) => setRecordsPath(e.target.value)}
            placeholder={discovered?.recordsPath || 'cel_counter_records.json 的完整路径'}
          />

          <label>整季报告目录 <span className="frame-stats-optional">（留空 = 自动找）</span></label>
          <Input
            value={reportsDir}
            onChange={(e) => setReportsDir(e.target.value)}
            placeholder={discovered?.reportsDir || `…\\reports`}
          />

          <div className="frame-stats-config-actions">
            <Button size="small" onClick={() => { void handleAutoDiscover(); }} loading={savingConfig}>
              恢复自动发现
            </Button>
          </div>

          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 6 }}>
            「留接口」的意思：任何检测器，只要能启动、并写出
            <code> cel_counter_records.json </code>（数组，含 name / avg_fps_filtered / duration_sec / total_filtered_cels）
            这样的文件，就能直接接进来；整季报告目录同理。文件位置和程序路径都在这里配。
          </Typography.Paragraph>
          <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
            没装计数器的话，可以从{' '}
            <a href="https://github.com/Re02VClife/ZSJC" target="_blank" rel="noreferrer">
              动画作画张数计数器（ZSJC）
            </a>
            {' '}的 Releases 下载（完整版 / 轻量版解压即用，无需 Python）。
          </Typography.Paragraph>
        </div>
      </Modal>

      {/* 扫描页「存到匹配番剧」的确认（受控 Modal，跟随主题） */}
      <Modal
        title="把这条检测记录存进番剧？"
        open={Boolean(pendingSave)}
        onCancel={() => setPendingSave(null)}
        onOk={() => { void confirmQuickSave(); }}
        confirmLoading={savingRecord}
        okText="保存并写入"
        cancelText="取消"
        width={460}
        destroyOnHidden
      >
        {pendingSave && (
          <div style={{ fontSize: 13, lineHeight: 1.9 }}>
            番剧：《{pendingSave.anime.title}》<br />
            张数：
            <span style={{ color: 'var(--text-muted)' }}>{fmtCels(pendingSave.anime.frameCount)}</span>
            {' → '}
            <b style={{ color: 'var(--brand-primary)' }}>{frameCountFromRecord(pendingSave.record)} 张/秒</b>
            <br />
            <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>
              会保存完整检测记录（{pendingSave.record.name}），并把张数写回 Excel（写前自动留快照）。
            </span>
          </div>
        )}
      </Modal>
    </>
  );
};

export default FrameStatsModal;
