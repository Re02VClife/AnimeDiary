/**
 * features/frame-stats/FrameRecordPicker — 给某部番挑一条检测记录
 *
 * 两个入口共用这一个组件：
 *   1. 详情面板的编辑模式（黄色区域）：采用后只把张数**填进输入框**，
 *      点「保存到 Excel」才真正写表 —— 和这个面板里别的字段一样是暂存语义。
 *   2. 张数统计面板：采用后直接写回 Excel（那边不在编辑态）。
 * 组件自己负责「记录落盘到 frame-stats.json」，怎么用这个张数由父级决定。
 */
import React, { useMemo, useState } from 'react';
import { Modal, Button, Input, Spin, Tag, Tooltip, Segmented, Empty, message, Popconfirm } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { animeKeyFor } from '../../../core/music-links';
import { frameCountFromRecord, scoreRecordMatch } from '../../../core/frame-stats';
import type { FrameStatRecord } from '../../../core/frame-stats';
import type { AnimeEntry } from '../../types';
import { removeFrameStatRecord, saveFrameStatRecord } from './frame-stats-service';
import { useFrameStats } from './use-frame-stats';
import { fmtCels, fmtCount, fmtDuration, fmtTime, sourceLabel } from './format';
import './FrameStats.css';

export interface FrameRecordPickerProps {
  open: boolean;
  anime: AnimeEntry | null;
  onClose: () => void;
  /** 采用一条记录（父级决定填输入框还是直接写表） */
  onPicked: (record: FrameStatRecord) => void | Promise<void>;
  /** 采用成功后的提示语（按记录定制），缺省用通用说法 */
  pickedHint?: (record: FrameStatRecord) => string;
  /** 底部说明（编辑模式强调还要点保存，统计面板强调会直接写表） */
  hint?: string;
}

type Kind = 'all' | 'live' | 'batch';

const KIND_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'live', label: '实时记录' },
  { value: 'batch', label: '整季报告' },
];

const FrameRecordPicker: React.FC<FrameRecordPickerProps> = ({
  open, anime, onClose, onPicked, pickedHint, hint,
}) => {
  const { state, scan, scanLoading, error, refreshState, refreshScan } = useFrameStats(open);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<Kind>('all');
  const [busyId, setBusyId] = useState<string | null>(null);

  const key = anime ? animeKeyFor(anime) : '';
  const savedEntry = useMemo(
    () => state?.entries.find((e) => e.key === key),
    [state, key],
  );
  const savedIds = useMemo(
    () => new Set((savedEntry?.records || []).map((r) => r.id)),
    [savedEntry],
  );

  const rows = useMemo(() => {
    const list = (scan?.records || [])
      .map((record) => ({ record, score: scoreRecordMatch(record, anime) }))
      // 名字 / ID 匹配得越准越靠前；都没匹配上就按时间倒序
      .sort((a, b) => (b.score - a.score) || (a.record.recordedAt < b.record.recordedAt ? 1 : -1));
    const q = query.trim().toLowerCase();
    return list.filter(({ record }) => {
      if (kind !== 'all' && record.source !== kind) return false;
      if (q && !record.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [scan, anime, kind, query]);

  const handleAdopt = async (record: FrameStatRecord) => {
    if (!anime) return;
    setBusyId(record.id);
    try {
      await saveFrameStatRecord(key, anime.title, record);
      await refreshState();
      await onPicked(record);
      message.success(
        (typeof pickedHint === 'function' ? pickedHint(record) : '')
          || `已保存检测记录：张数 ${fmtCels(record.celsPerSecond)} 张/秒`,
      );
      onClose();
    } catch (e) {
      message.error('保存检测记录失败：' + (e instanceof Error ? e.message : '未知错误'));
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (record: FrameStatRecord) => {
    try {
      await removeFrameStatRecord(key, record.id);
      await refreshState();
      message.success('已删除这条检测记录');
    } catch (e) {
      message.error('删除失败：' + (e instanceof Error ? e.message : '未知错误'));
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      width={760}
      destroyOnHidden
      title={anime ? `💾 保存检测记录 · 《${anime.title}》` : '💾 保存检测记录'}
      footer={(
        <div className="frame-picker-footer">
          <span className="frame-picker-footnote">
            实时记录与整季报告都来自本机的「张数计数器」，这里只挑一条挂到本番上。
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button icon={<ReloadOutlined />} onClick={() => { void refreshScan().catch(() => undefined); }} loading={scanLoading}>
              重新扫描
            </Button>
            <Button onClick={onClose}>关闭</Button>
          </div>
        </div>
      )}
    >
      <div className="frame-picker-toolbar">
        <Input
          allowClear
          size="small"
          placeholder="按记录名筛选…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ flex: 1, minWidth: 160 }}
        />
        <Segmented
          size="small"
          value={kind}
          onChange={(v) => setKind(v as Kind)}
          options={KIND_OPTIONS}
        />
      </div>

      <div className="frame-picker-sources">
        <span title={scan?.live.path}>
          实时记录：{scan ? `${scan.live.count} 条` : '—'}
          {scan?.live.error ? `（${scan.live.error}）` : ''}
        </span>
        <span title={scan?.reports.dir}>
          整季报告：{scan ? `${scan.reports.count} 份` : '—'}
          {scan?.reports.error ? `（${scan.reports.error}）` : ''}
        </span>
        {savedEntry && savedEntry.records.length > 0 && (
          <span className="frame-picker-saved">
            本番已保存 {savedEntry.records.length} 条 · 最新 {fmtCels(savedEntry.records[0].celsPerSecond)} 张/秒
          </span>
        )}
      </div>

      {error && <div className="frame-stats-error">{error}</div>}

      <Spin spinning={scanLoading}>
        {rows.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={(
              <span className="frame-stats-empty">
                {scan && (scan.live.count > 0 || scan.reports.count > 0)
                  ? '没有符合条件的记录'
                  : '还没读到检测记录：先点「启动计数器」跑一次，或到「路径设置」里指定记录文件'}
              </span>
            )}
            style={{ padding: '20px 0' }}
          />
        ) : (
          <div className="frame-record-list">
            {rows.map(({ record, score }) => {
              const saved = savedIds.has(record.id);
              return (
                <div className="frame-record-row" key={record.id}>
                  <div className="frame-record-main">
                    <div className="frame-record-title">
                      <span className="frame-record-name">{record.name}</span>
                      <Tag className="frame-tag">{sourceLabel(record.source)}</Tag>
                      {score >= 0.9 && <Tag color="magenta">名字匹配</Tag>}
                      {score > 0 && score < 0.9 && <Tag color="gold">可能匹配</Tag>}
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
                      <>
                        <Tag color="green" style={{ marginInlineEnd: 4 }}>已保存</Tag>
                        <Popconfirm
                          title="从本番删掉这条记录？"
                          okText="删除" cancelText="取消"
                          onConfirm={() => { void handleRemove(record); }}
                        >
                          <Button size="small" type="text" danger>删除</Button>
                        </Popconfirm>
                      </>
                    ) : (
                      <Tooltip title={`把张数 ${fmtCels(frameCountFromRecord(record))} 用于本番`}>
                        <Button
                          size="small"
                          type="primary"
                          loading={busyId === record.id}
                          onClick={() => { void handleAdopt(record); }}
                        >
                          采用
                        </Button>
                      </Tooltip>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Spin>

      <div className="frame-picker-hint">
        {hint || '采用后：记录存进本机的「张数检测」档案；张数会填进详情面板的「张数」框，点「保存到 Excel」才写进表格。'}
      </div>
    </Modal>
  );
};

export default FrameRecordPicker;
