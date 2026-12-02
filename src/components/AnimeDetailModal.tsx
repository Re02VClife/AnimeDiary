import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { message, Modal, InputNumber, Input, Tag, Descriptions, Button, Space, Tooltip, Select, Popover, Image, Typography, Checkbox, Slider, Segmented, DatePicker, Popconfirm } from 'antd';
import { SaveOutlined, PlusOutlined, EditOutlined, LeftOutlined, RightOutlined, PictureOutlined, ImportOutlined, ThunderboltOutlined, TagOutlined, SearchOutlined, DeleteOutlined, RocketOutlined, DatabaseOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import type { Dayjs } from 'dayjs';
import type { AnimeEntry, AnimeTag, DimensionScore, DimensionReview, AnimeCategory, BangumiSearchItem, Dimension, DetailLayoutConfig, ReviewMeta, ReviewTimeline } from '../types';
import { DEFAULT_DIMENSIONS, DIMENSION_LABEL_MAP, CATEGORY_CONFIG, DEFAULT_FIELD_CONFIG, DEFAULT_DETAIL_LAYOUT, CHARACTER_TEMPLATE_ID } from '../types';
import { getTemplate, getTemplateDimensions, loadTemplates, updateTemplate, parsePosterFocus } from '../../features/anime-data/template-service';
import type { TemplateFieldConfig } from '../types';
import { fetchPoster, savePosterUrlToExcel } from '../../features/anime-data/excel-service';
import { loadImages, saveImage as saveImageToLocal } from '../../features/image-management/image-service';
import { addToPosterBlacklist, loadPosterBlacklist, savePosterOverride, loadPosterPositions, savePosterPosition } from '../../features/anime-data/storage-service';
import { formatReleaseDateCn, parseReleaseDate } from '../../core/date';
import { round2, formatScore, fmt2 } from '../../core/math';
import { calcEntryOverall } from '../../core/overall';
import { singleAnimeAnalysis, autoTag } from '../../features/ai-analysis';
import type { SingleAnimeAnalysisResult, AutoTagResult } from '../../features/ai-analysis';
import { hasAIConfig, getAIPermission } from '../../features/ai-analysis';
import { createTagProposal, proposalAdditions } from '../../core/ai-proposal';
import RadarChart from './RadarChart';
import ImageManager from './ImageManager';
import ScoreSlider from '../../features/anime-detail/ScoreSlider';
import { useCutoutIndex } from '../../features/image-management/use-cutout-index';
import { applyCutout, fallbackPosterUrl } from '../../features/image-management/cutout-service';
import { workTitleSimilarity } from '../../core/character';
import { alignReviewSegments, nowReviewTime, normalizeWatchCount, reviewFallbackTime, splitReviewParagraphs, reviewAnchor } from '../../core/review-timeline';
import ReviewTimelineView from './ReviewTimeline';
import { useReviewDisplayPrefs } from '../features/review-timeline/review-display-prefs';
import CharacterVoiceBar from '../../features/character-voice/CharacterVoiceBar';
import WatchPanel from '../../plugins/watch-analysis/ui/WatchPanel';
import type { WatchPanelEpisode } from '../../plugins/watch-analysis/ui/WatchPanel';
import { useLocalEpisodes } from '../features/local-library/local-store';
import { animeKeyFor } from '../../core/music-links';
import FrameRecordPicker from '../features/frame-stats/FrameRecordPicker';
import { launchFrameCounter } from '../features/frame-stats/frame-stats-service';
import { useFrameStats } from '../features/frame-stats/use-frame-stats';
import { frameCountFromRecord } from '../../core/frame-stats';
import { fmtCels, fmtTime } from '../features/frame-stats/format';
import type { FrameStatRecord } from '../../core/frame-stats';

const { TextArea } = Input;
const { Paragraph } = Typography;

/**
 * 上映年月的下拉选项。
 * 用两个下拉取代 antd 的月份 DatePicker：DatePicker 的表头可以一路下钻到
 * 「年代面板」（1990-1999 … 2100-2109），既没用又容易被当成"不合理的年份"。
 * 范围 1949 ~ 明年，倒序排列（新番在最上面），支持输入年份搜索。
 */
const RELEASE_YEAR_OPTIONS = (() => {
  const newest = dayjs().year() + 1;
  const opts: { value: number; label: string }[] = [];
  for (let y = newest; y >= 1949; y--) opts.push({ value: y, label: `${y}年` });
  return opts;
})();
/** 月份下拉（中文 1月~12月） */
const MONTH_OPTIONS = Array.from({ length: 12 }, (_, i) => ({ value: i, label: `${i + 1}月` }));

interface AnimeDetailModalProps {
  anime: AnimeEntry | null;
  open: boolean;
  onClose: () => void;
  onSave: (entry: AnimeEntry, keepModal?: boolean) => Promise<void>;
  onNavigate?: (anime: AnimeEntry) => void;
  /** 从列表移除该条目（软删除：只加进本地黑名单，Excel 数据不动） */
  onDelete?: (animeId: string) => void;
  /** 新建条目（点击未建卡的角色标签时创建角色卡） */
  onAddAnime?: (entry: AnimeEntry) => void;
  allAnime?: AnimeEntry[];
  /**
   * 当前网格的显示顺序（App 的 filteredAnime）。
   * 上/下一张按它取相邻条目；缺省时退回 allAnime。
   */
  navList?: AnimeEntry[];
  onPosterChange?: (animeId: string, posterUrl: string) => void;
  imgHeight?: number;
  editMode?: boolean;
  radarMode?: 'percentile' | 'fixed';
  radarMin?: number;
  /** FLIP 打开过渡中 — 隐藏海报，等克隆动画完成后再显示 */
  posterHidden?: boolean;
  /** Modal 内容淡入控制：捕获阶段隐藏，捕获后开始淡入（与克隆飞入同步） */
  contentHidden?: boolean;
  /** 点「音声」那一行的 ♪ → 打开音乐候选框 */
  onOpenMusic?: (anime: AnimeEntry) => void;
  /** 点「AI 影评」→ 打开影评面板（拉片数据 + 多模态模型） */
  onOpenAiReview?: (anime: AnimeEntry) => void;
}

/**
 * 「所属作品 ↔ 条目」跳转的匹配阈值，故意低于 core 的 LOW_CONFIDENCE(0.6)。
 *
 * 那个 0.6 是给「自动写入数据」把关的（宁可让人工确认），而跳转是可逆的交互：
 * 跳错了返回即可。卡在 0.6 会让简繁差异（义妹/義妹 0.47）、同音字
 * （莉兹/利兹 0.52）、助词差异（亚托莉 -我挚爱的时光- 0.44）这些明明
 * 是同一部作品的记录点不动。
 * 实测 101 张角色卡：阈值 0.6 只能跳 87 张，0.45 能跳 97 张；
 * 剩下 4 张是译名差异过大（超辉夜姬！↔ 超时空辉夜姬 0.35），
 * 这种强行匹配反而会跳错，所以宁可让它显示成不可点的灰标签。
 */
const WORK_JUMP_THRESHOLD = 0.45;

const AnimeDetailModal: React.FC<AnimeDetailModalProps> = ({
  anime, open, onClose, onSave, onNavigate, onDelete, onAddAnime, allAnime = [], navList, onPosterChange, imgHeight = 360,
  editMode = false, radarMode = 'percentile', radarMin,
  posterHidden = false,
  contentHidden = false,
  onOpenMusic,
  onOpenAiReview,
}) => {
  const [scores, setScores] = useState<DimensionScore[]>([]);
  const [review, setReview] = useState('');
  /** 看过几遍（1 = 只看过一遍）。评价区的分段时间也与它一起存进「评价元数据」列 */
  const [watchCount, setWatchCount] = useState(1);
  const [tags, setTags] = useState<AnimeTag[]>([]);
  const [dimReviews, setDimReviews] = useState<DimensionReview[]>([]);
  const [category, setCategory] = useState<AnimeCategory>('watched');
  const [saving, setSaving] = useState(false);
  /** 「拉片分析」面板开关（选集 + 逐帧看 + 生成分镜图） */
  const [watchPanelOpen, setWatchPanelOpen] = useState(false);
  /** 评价时间底纹 / 悬停气泡的显示偏好（存 localStorage，设置面板里改） */
  const { prefs: reviewDisplayPrefs } = useReviewDisplayPrefs();
  const [tagInput, setTagInput] = useState('');
  const [showTagPicker, setShowTagPicker] = useState(false);
  /**
   * 角色名列表（Excel 的 AA/AD/AG/AJ 四列）。
   * 以前这里没有录入入口 —— 段落在 `characters.length > 0` 时才渲染，
   * 而内容只能去 Excel 里手填，导致「想建角色卡却没有角色名」。
   */
  const [characters, setCharacters] = useState<string[]>([]);
  const [charInput, setCharInput] = useState('');
  const [editingDimReview, setEditingDimReview] = useState<string | null>(null);
  const [editing, setEditing] = useState(false); // 编辑模式开关

  /**
   * 张数检测（外部「张数计数器」）。
   *
   * 入口只在编辑模式出现（黄色区域那两个按钮）：启动程序 + 把记录挂到本番。
   * 记录本身由服务端存进 frame-stats.json；这里拿它只为了显示「已存几条 / 最近的值」。
   * 读取放在编辑模式才开：正常浏览时不必为每部番拉一次记录。
   */
  const [framePickerOpen, setFramePickerOpen] = useState(false);
  const [counterLaunching, setCounterLaunching] = useState(false);
  const frameStats = useFrameStats(open && editing);
  const savedFrameEntry = useMemo(
    () => (anime ? frameStats.state?.entries.find((e) => e.key === animeKeyFor(anime)) : undefined),
    [frameStats.state, anime],
  );
  const latestFrameRecord = savedFrameEntry?.records[0];

  /**
   * 本地番剧库里的集 → 拉片面板要的形状。
   *
   * 为什么在这里拼绝对路径：`/api/watch/analyze` 也能自己从绑定目录解析，
   * 但详情页已经拿到了扫好的 episodes（`useLocalEpisodes` 走的是内存里的 store），
   * 直接传过去能省掉服务端一次全库 scanAll。
   */
  const localEpisodes = useLocalEpisodes(anime);
  const watchEpisodes = useMemo<WatchPanelEpisode[]>(() => {
    return (localEpisodes ?? []).map((ep) => ({
      number: ep.number,
      fileName: ep.fileName,
      // relPath 是 `/` 分隔的相对路径；Windows 也认正斜杠
      videoFile: `${ep.dirPath.replace(/[\\/]+$/, '')}/${ep.relPath}`,
    }));
  }, [localEpisodes]);
  const [sliderDim, setSliderDim] = useState<string | null>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  // 雷达图重绘 key（每次打开 +1，强制重播动画）
  const [radarKey, setRadarKey] = useState(0);
  useEffect(() => {
    if (open) setRadarKey((k) => k + 1);
  }, [open]);

  // 维度排名浮层状态
  /**
   * 悬停中的维度（只记 key，不记分数）。
   *
   * 分数必须每次从 `scores` 现取：以前这里连分数一起存，拖滑条时榜单一直拿
   * 进入那一瞬间的旧值，只有鼠标移开再移回来才「刷新」。
   */
  const [hoveredDim, setHoveredDim] = useState<{ key: string } | null>(null);
  const [rankingVisible, setRankingVisible] = useState(false);
  const hoverLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const higherPanelRef = useRef<HTMLDivElement | null>(null);

  // 编辑中的基本信息
  const [editTitle, setEditTitle] = useState('');
  const [editReleaseDate, setEditReleaseDate] = useState<Dayjs | null>(null);
  const [editWatchDate, setEditWatchDate] = useState<Dayjs | null>(null);
  const [editBgmScore, setEditBgmScore] = useState<number | undefined>();
  const [editAnilistScore, setEditAnilistScore] = useState<number | undefined>();
  const [editStudio, setEditStudio] = useState('');
  const [editFrameCount, setEditFrameCount] = useState<number | undefined>();
  const [editSearchAlias, setEditSearchAlias] = useState('');
  const [editBangumiId, setEditBangumiId] = useState<number | undefined>();
  const [editEpisodes, setEditEpisodes] = useState<number | undefined>();
  const [editCurrentEpisode, setEditCurrentEpisode] = useState<number | undefined>();
  const [templateId, setTemplateId] = useState<string | undefined>();
  const [customFields, setCustomFields] = useState<Record<string, string | number>>({});
  const [link, setLink] = useState('');
  const [posterUrl, setPosterUrl] = useState('');
  /**
   * 去底立绘索引。只在**渲染**时替换 src，绝不写回 posterUrl state ——
   * state 会被 handleSave 写进 Excel，如果里面存的是 cover-nobg.png，
   * 一旦撤销去底（删掉该文件）海报就会指向不存在的路径而消失。
   */
  const cutoutNames = useCutoutIndex();
  const [allImages, setAllImages] = useState<string[]>([]);
  const [slideIdx, setSlideIdx] = useState(0);
  /**
   * allImages 的实时镜像。
   *
   * 轮播定时器是在那个 effect 里按**当时那次渲染的闭包**启动的，闭包里的 allImages 会过期：
   * 从有 3 张图的条目切到只有 1 张图的条目后，定时器仍按旧长度（3）取模，
   * slideIdx 于是涨到超出实际长度，allImages[slideIdx] 变成 undefined
   * → <img src={undefined}> 什么都不加载，只剩容器渐变底 + alt 文字，
   * 看起来就是「海报展示几秒后自己变成了默认图」。
   */
  const allImagesRef = useRef<string[]>([]);
  useEffect(() => { allImagesRef.current = allImages; }, [allImages]);
  /** 当前轮播到的图；slideIdx 万一越界就退回第一张，绝不渲染出 src=undefined 的 <img> */
  const slideImage = allImages[slideIdx] ?? allImages[0];

  /**
   * 轮播跟着 allImages.length 走，而不是"打开条目时启动一次"。
   *
   * 打开条目的那一刻本地图片还在异步加载，allImages 只有海报 1 张，
   * 于是多图条目的自动轮播实际上从来没启动过；而旧实现用闭包里的长度开定时器，
   * 切到单图条目后又会算出越界的 slideIdx（海报变成空 src，只剩渐变底 + alt 文字）。
   * 交给这个 effect 统一评估，两个毛病一起消失；手动翻页仍然会 stopSlide 停住，
   * 直到换条目（length 变化）才重新开始。
   */
  useEffect(() => {
    if (!open || allImages.length <= 1) { stopSlide(); return; }
    if (slideTimer.current) return; // 已经在轮播
    startSlide();
  }, [open, allImages.length]);
  const [imageManagerOpen, setImageManagerOpen] = useState(false);
  const [posX, setPosX] = useState(50); // 海报焦点 X (0-100)
  const [posY, setPosY] = useState(50); // 海报焦点 Y (0-100)
  const [dragging, setDragging] = useState(false);
  const [previewVisible, setPreviewVisible] = useState(false); // 原图预览
  const [savingPoster, setSavingPoster] = useState(false); // 保存封面中

  // ── 布局自定义状态（编辑模式下可拖动调整） ──
  const [layoutCfg, setLayoutCfg] = useState<DetailLayoutConfig>(DEFAULT_DETAIL_LAYOUT);
  const [dragKey, setDragKey] = useState<string | null>(null); // 正在拖拽的区块 key
  const [dragOverKey, setDragOverKey] = useState<string | null>(null); // 拖拽悬停目标 key
  const [colDividerDragging, setColDividerDragging] = useState(false); // 正在拖动分栏分隔条
  const layoutSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── 前后番剧导航 ──
  /**
   * 上/下一张跟随**当前网格的显示顺序**（filteredAnime：已按模板/分类/搜索/标签/排序过滤），
   * 而不是 allAnime（Excel 原始行序）。
   *
   * 用 allAnime 时会错位到"另一个维度下的邻居"：按观看时间排序打开
   * RE:从零开始的异世界生活4下半（10-02），下一张本该是无职转生3上半（09-28），
   * 却跳到了记忆管理局（Excel 里恰好排在它后面）。
   *
   * 当前条目不在网格里时（从时间轴、排行榜点进来）退回全量列表，保证导航仍可用。
   */
  const navSequence = useMemo(() => {
    if (!anime) return [];
    if (navList && navList.some((a) => a.id === anime.id)) return navList;
    return allAnime;
  }, [anime, navList, allAnime]);

  const navIndex = useMemo(() => {
    if (!anime) return -1;
    return navSequence.findIndex((a) => a.id === anime.id);
  }, [anime, navSequence]);

  const prevAnime = navIndex > 0 ? navSequence[navIndex - 1] : null;
  const nextAnime = navIndex >= 0 && navIndex < navSequence.length - 1 ? navSequence[navIndex + 1] : null;

  const handleNavigate = useCallback((target: AnimeEntry) => {
    onNavigate?.(target);
  }, [onNavigate]);

  // ── 角色卡：角色名 → 已建角色卡（templateId='character' 且标题=角色名） ──
  const characterCards = useMemo(() => {
    const map = new Map<string, AnimeEntry>();
    for (const a of allAnime) {
      if (a.templateId === CHARACTER_TEMPLATE_ID) map.set(a.title, a);
    }
    return map;
  }, [allAnime]);

  /**
   * 「所属作品」里记录的名字 → 实际条目。
   *
   * 记录的作品名来自 Bangumi 解析，与卡片标题常有出入（中文译名 / 副标题 /
   * 第几季 / 全角半角），所以按相似度取最佳匹配并设阈值，
   * 匹配不上就退化成普通标签 —— 记录里本来就允许写未收录的小说、游戏。
   */
  const resolveWorkEntry = (name: string): AnimeEntry | null => {
    let best: AnimeEntry | null = null;
    let bestScore = 0;
    for (const a of allAnime) {
      if (a.templateId === CHARACTER_TEMPLATE_ID) continue;
      const score = workTitleSimilarity(a.title, name);
      if (score > bestScore) { bestScore = score; best = a; }
    }
    return best && bestScore >= WORK_JUMP_THRESHOLD ? best : null;
  };

  /**
   * 归属当前作品的角色卡（由角色卡的「所属作品」反查）。
   *
   * 与 Excel 里的 4 个角色名槽是两条独立线索：角色名槽要人去填、上限 4 个，
   * 而这里只要角色卡写了这部作品就会出现，用来「从番剧跳到已有角色卡」不会漏。
   */
  /**
   * 已经出现在「角色名槽」里、而且已经建卡的条目 id。
   * 这些槽位上的标签本身就能点击跳转，反查列表里再列一次就是同一批角色
   * 上下显示两遍 —— Excel 里本来就填了角色名时必现。
   */
  const shownCardIds = useMemo(() => {
    const ids = new Set<string>();
    for (const name of characters) {
      const card = characterCards.get(name);
      if (card) ids.add(card.id);
    }
    return ids;
  }, [characters, characterCards]);

  const relatedCards = useMemo(() => {
    if (!anime || anime.templateId === CHARACTER_TEMPLATE_ID) return [];
    const out: AnimeEntry[] = [];
    for (const a of allAnime) {
      if (a.templateId !== CHARACTER_TEMPLATE_ID) continue;
      const works = String(a.customFields?.char_source || '').split('/').filter(Boolean);
      // 判据是「最佳匹配是否就是当前这部」，而不是「相似度是否达标」——
      // 后者会让同一系列的每一部都列出全部角色卡（实测 45 部虚高 vs 32 部真实归属）
      if (!works.some((w) => resolveWorkEntry(w)?.id === anime.id)) continue;
      if (shownCardIds.has(a.id)) continue;
      out.push(a);
    }
    return out;
  }, [anime, allAnime, shownCardIds]);

  // 可绑定的作品选项（非角色卡条目标题，供"所属作品"模糊搜索多选）
  const sourceWorkOptions = useMemo(() => {
    const titles = new Set<string>();
    for (const a of allAnime) {
      if (a.templateId !== CHARACTER_TEMPLATE_ID && a.title) titles.add(a.title);
    }
    return Array.from(titles).map((t) => ({ value: t, label: t }));
  }, [allAnime]);

  // 任意条目的加权总评（用于角色卡 Tooltip）。维度来源与网格/侧栏完全一致，
  // 统一走 core/overall 的 calcEntryOverall，别再在这里手抄加权循环。
  const calcCardOverall = (entry: AnimeEntry): number =>
    calcEntryOverall(entry, getTemplateDimensions);

  // 点击角色标签：已建卡 → 跳转角色卡；未建卡 → 新建角色卡并进入编辑
  const handleCharacterClick = (name: string) => {
    const card = characterCards.get(name);
    if (card) { onNavigate?.(card); return; }
    if (!onAddAnime || !anime) return;
    const today = new Date().toISOString().split('T')[0];
    onAddAnime({
      id: 'char-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      title: name,
      posterUrl: posterUrl || anime.posterUrl, // 继承番剧海报（posterUrl state 含懒加载结果）
      category: 'watching',
      tags: [],
      templateId: CHARACTER_TEMPLATE_ID,
      scores: [],
      customFields: { char_source: anime.title }, // 预填所属作品 = 当前番剧名
      createdAt: today,
      updatedAt: today,
    });
  };

  /**
   * 「正在编辑的条目」：把面板里的本地 state（scores / templateId）盖到持久化条目上。
   *
   * 雷达图和维度排名榜都必须读它。以前它们读的是 `anime`（上次保存进 Excel 的
   * 快照），于是拖评分滑条时只有数字在动，图与榜单要关掉面板重开才刷新。
   */
  const liveAnime = useMemo<AnimeEntry | null>(
    () => (anime ? { ...anime, scores, templateId } : null),
    [anime, scores, templateId],
  );

  /**
   * 雷达图的样本池：编辑时用「当前分数」顶替原条目，好让百分位分布跟着实时分数走。
   * 只读态直接复用 allAnime 的引用，避免每次渲染都白算一遍分布。
   */
  const radarAnimeList = useMemo(() => {
    if (!liveAnime || !editing) return allAnime;
    return allAnime.map((a) => (a.id === liveAnime.id ? liveAnime : a));
  }, [allAnime, editing, liveAnime]);

  // ── 维度排名浮层：计算悬停维度的近 20 项 ──
  const nearbyRanking = useMemo(() => {
    if (!hoveredDim || !anime) return null;
    const currentTid = anime.templateId || 'default';
    // 同模板、有该维度分数的其他条目
    const entries = allAnime
      .filter((a) => {
        const t = a.templateId || 'default';
        return t === currentTid && a.id !== anime.id;
      })
      .map((a) => {
        const s = a.scores.find((sc) => sc.dimensionKey === hoveredDim.key)?.score ?? 0;
        return { entry: a, score: s };
      })
      .filter((a) => a.score > 0);

    // 当前分数每次都从本地 state 现取 —— 拖滑条时榜单才会跟着分界移动
    const currentScore = scores.find((s) => s.dimensionKey === hoveredDim.key)?.score ?? 0;
    // 按分数降序排列
    entries.sort((a, b) => b.score - a.score);

    // 同分值条目左右对半分
    const strictlyHigher = entries.filter((a) => a.score > currentScore);
    const strictlyLower = entries.filter((a) => a.score < currentScore);
    const sameScore = entries.filter((a) => a.score === currentScore);
    const halfN = Math.ceil(sameScore.length / 2);

    // 左侧「更高」：严格高分 + 前一半同分 → 降序，取最接近的 20 项（在列表底部）
    const higherCombined = [...strictlyHigher, ...sameScore.slice(0, halfN)];
    const higher = higherCombined.slice(-20);
    // 右侧「更低」：后一半同分 + 严格低分 → 降序，取最接近的 20 项（在列表顶部）
    const lowerCombined = [...sameScore.slice(halfN), ...strictlyLower];
    const lower = lowerCombined.slice(0, 20);

    return { higher, lower };
  }, [hoveredDim, anime, allAnime, scores]);

  // 左侧面板数据更新时自动滚到底部（最接近当前分的条目在底部）
  useEffect(() => {
    if (nearbyRanking?.higher.length && higherPanelRef.current && rankingVisible) {
      higherPanelRef.current.scrollTop = higherPanelRef.current.scrollHeight;
    }
  }, [nearbyRanking?.higher, rankingVisible]);

  // 维度行鼠标进入 → 立即显示（只记维度 key，分数在渲染时现取，见 nearbyRanking）
  const handleDimEnter = useCallback((dimKey: string) => {
    if (hoverLeaveTimerRef.current) { clearTimeout(hoverLeaveTimerRef.current); hoverLeaveTimerRef.current = null; }
    setHoveredDim({ key: dimKey });
    setRankingVisible(true);
  }, []);

  // 维度行鼠标离开 → 2 秒后渐隐；但滑条正开在这一维上时别收，用户还在调分
  const handleDimLeave = useCallback(() => {
    if (sliderDim && hoveredDim?.key === sliderDim) return;
    hoverLeaveTimerRef.current = setTimeout(() => {
      setRankingVisible(false);
    }, 2000);
  }, [sliderDim, hoveredDim]);

  // 排名条目点击 → 跳转到对应番剧
  const handleRankingClick = useCallback((entry: AnimeEntry) => {
    // 清除浮层
    if (hoverLeaveTimerRef.current) { clearTimeout(hoverLeaveTimerRef.current); }
    setRankingVisible(false);
    setHoveredDim(null);
    onNavigate?.(entry);
  }, [onNavigate]);

  // AI 深度分析状态
  const [aiAnalysisLoading, setAiAnalysisLoading] = useState(false);
  const [aiAnalysisResult, setAiAnalysisResult] = useState<SingleAnimeAnalysisResult | null>(null);
  const [aiAnalysisError, setAiAnalysisError] = useState<string | null>(null);

  // 智能打 Tag 状态
  const [autoTagLoading, setAutoTagLoading] = useState(false);
  const [autoTagResult, setAutoTagResult] = useState<AutoTagResult | null>(null);

  // 重新检索状态
  const [reSearching, setReSearching] = useState(false);
  const [reSearchResults, setReSearchResults] = useState<(BangumiSearchItem & { source?: 'anilist' | 'bangumi'; searchTerm?: string })[]>([]);
  const [showReSearch, setShowReSearch] = useState(false);

  /** 执行单番深度分析 */
  const handleAIAnalysis = async () => {
    if (!anime || !hasAIConfig()) {
      message.warning('请先在侧栏 AI 设置中配置 API Key');
      return;
    }
    setAiAnalysisLoading(true);
    setAiAnalysisError(null);
    setAiAnalysisResult(null);
    try {
      const result = await singleAnimeAnalysis(anime, allAnime);
      setAiAnalysisResult(result);
    } catch (e) {
      setAiAnalysisError(e instanceof Error ? e.message : '分析失败');
    } finally {
      setAiAnalysisLoading(false);
    }
  };

  /** 执行智能打 Tag */
  const handleAutoTag = async () => {
    if (!anime || !hasAIConfig()) {
      message.warning('请先在侧栏 AI 设置中配置 API Key');
      return;
    }
    setAutoTagLoading(true);
    setAutoTagResult(null);
    try {
      const result = await autoTag(anime);
      setAutoTagResult(result);
    } catch (e) {
      message.error(e instanceof Error ? e.message : '打标签失败');
    } finally {
      setAutoTagLoading(false);
    }
  };

  /** 采纳建议标签 */
  const adoptTag = (name: string) => {
    if (tags.some((t) => t.name === name)) {
      message.warning('标签已存在');
      return;
    }
    setTags((prev) => [...prev, { name, highlighted: true }]);
    setAutoTagResult((prev) => {
      if (!prev) return null;
      return {
        ...prev,
        suggestedTags: prev.suggestedTags.filter((t) => t.name !== name),
      };
    });
    message.success(`已添加标签「${name}」`);
  };

  /** 当前生效的 AI 写权限（三档）——决定「全部采纳」出不出现、要不要确认 */
  const aiPermission = getAIPermission();

  /** 把剩下的建议一次加完（write 档直接执行，confirm 档由 Popconfirm 兜住） */
  const adoptAllTags = () => {
    const pending = autoTagResult?.suggestedTags || [];
    if (pending.length === 0) return;
    const existing = new Set(tags.map((t) => t.name));
    const additions = pending
      .filter((t) => !existing.has(t.name))
      .map((t) => ({ name: t.name, highlighted: true }));
    if (additions.length === 0) {
      message.warning('这些标签都已存在');
      setAutoTagResult(null);
      return;
    }
    setTags((prev) => [...prev, ...additions]);
    setAutoTagResult(null);
    message.success(`已采纳 ${additions.length} 个建议标签`);
  };

  /**
   * confirm 档要展示的「提议」。用 core/ai-proposal 的同一个结构生成，
   * 将来对话窗口里确认的也是它 —— 两处不该各写一套描述。
   */
  const tagProposal = useMemo(() => {
    if (!anime || !autoTagResult || autoTagResult.suggestedTags.length === 0) return null;
    return createTagProposal(
      anime.id,
      anime.title,
      tags.map((t) => t.name),
      autoTagResult.suggestedTags.map((t) => t.name),
    );
  }, [anime, autoTagResult, tags]);

  /** 重新检索：中文名 + 检索名各搜一遍，合并去重 */
  const handleReSearch = async (force = false) => {
    const kw = editTitle.trim();
    const alias = editSearchAlias.trim();
    if (!kw) return;
    setReSearching(true);
    setShowReSearch(true);

    const allResults: (BangumiSearchItem & { source?: 'anilist' | 'bangumi'; searchTerm?: string })[] = [];
    const seenNames = new Set<string>();

    /** 用一个关键词搜索两个 API */
    const searchOne = async (keyword: string, label: string) => {
      const forceParam = force ? '&force=1' : '';
      // AniList
      try {
        const alResp = await fetch(`/api/anilist/search?keyword=${encodeURIComponent(keyword)}${forceParam}`);
        if (alResp.ok) {
          const alData = await alResp.json();
          for (const item of (alData.list || [])) {
            const nameKey = (item.name_cn || item.name).trim();
            if (!seenNames.has(nameKey)) {
              seenNames.add(nameKey);
              allResults.push({ ...item, source: 'anilist' as const, searchTerm: label });
            }
          }
        }
      } catch { /* ignore */ }
      // Bangumi
      try {
        const bgmResp = await fetch(`/api/bangumi/search?keyword=${encodeURIComponent(keyword)}${forceParam}`);
        if (bgmResp.ok) {
          const bgmData = await bgmResp.json();
          for (const item of (bgmData.list || [])) {
            const nameKey = (item.name_cn || item.name).trim();
            if (!seenNames.has(nameKey)) {
              seenNames.add(nameKey);
              allResults.push({ ...item, source: 'bangumi' as const, searchTerm: label });
            }
          }
        }
      } catch { /* ignore */ }
    };

    try {
      // 用中文名搜索
      await searchOne(kw, kw);
      // 用检索名再搜一遍（如果不同）
      if (alias && alias !== kw) {
        await searchOne(alias, alias);
      }
      setReSearchResults(allResults);
    } catch {
      setReSearchResults([]);
      message.info('搜索暂不可用');
    } finally {
      setReSearching(false);
    }
  };

  /** 当前选中的导入项 */
  const [importItem, setImportItem] = useState<(BangumiSearchItem & { source?: 'anilist' | 'bangumi' }) | null>(null);
  const [importChecks, setImportChecks] = useState({
    title: true, searchAlias: true, bgmScore: true, poster: true,
    date: true, summary: true, bangumiId: true,
  });

  /** 执行导入：按勾选字段写入 */
  const doImport = () => {
    const item = importItem;
    if (!item) return;
    const name = item.name_cn || item.name;
    // 按勾选导入各项
    if (importChecks.title && (!editTitle.trim() || editTitle.trim() === anime?.title)) {
      setEditTitle(name);
    }
    if (importChecks.searchAlias && item.name_cn && item.name !== item.name_cn) {
      setEditSearchAlias(item.name);
    }
    if (importChecks.bgmScore && item.rating?.score) {
      setEditBgmScore(item.rating.score);
    }
    if (importChecks.bangumiId && item.id && item.source === 'bangumi') {
      setEditBangumiId(item.id);
    }
    if (importChecks.poster) {
      const poster = item.images?.large || item.images?.common || '';
      if (poster && poster !== posterUrl) {
        setPosterUrl(poster);
        setAllImages((prev) => {
          const filtered = prev.filter((u) => u !== poster);
          return [poster, ...filtered];
        });
        setSlideIdx(0);
      }
    }
    if (importChecks.date && item.air_date && !editReleaseDate) {
      setEditReleaseDate(parseMonthStr(item.air_date));
    }
    if (importChecks.summary && item.summary && !review.trim()) {
      setReview(item.summary.slice(0, 300));
    }
    setImportItem(null);
    setShowReSearch(false);
    setReSearchResults([]);
    message.success(`已导入「${name}」的信息`);
  };
  const handleSavePoster = async () => {
    if (!anime) return;
    const currentUrl = slideImage;
    if (!currentUrl || currentUrl.startsWith('/api/images/')) return; // 已是本地文件
    setSavingPoster(true);
    try {
      // 通过 Vite 代理获取外部图片的 base64（避免跨域）
      const resp = await fetch(`/api/images/proxy?url=${encodeURIComponent(currentUrl)}`);
      if (!resp.ok) throw new Error('获取封面失败');
      const blob = await resp.blob();
      const dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.readAsDataURL(blob);
      });
      const entry = await saveImageToLocal(dataUrl, anime.title);
      // 替换轮播中的封面为本地版本
      setAllImages((prev) => {
        const updated = [...prev];
        updated[slideIdx] = entry.dataUrl;
        return updated;
      });
      setPosterUrl(entry.dataUrl);
      savePosterOverride(anime.id, entry.dataUrl).catch(() => {});
      onPosterChange?.(anime.id, entry.dataUrl);
      // 同步写入 Excel
      savePosterUrlToExcel({ ...anime, posterUrl: entry.dataUrl }).catch(() => {});
      message.success(`封面已保存到本地：${entry.fileName}`);
    } catch (e) {
      message.error('保存封面失败');
    } finally {
      setSavingPoster(false);
    }
  };
  const dragStart = useRef<{ x: number; y: number; px: number; py: number }>({ x: 0, y: 0, px: 50, py: 50 });
  const curPos = useRef({ x: 50, y: 50 });
  const slideTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  // 停止轮播
  const stopSlide = () => {
    if (slideTimer.current) { clearInterval(slideTimer.current); slideTimer.current = null; }
  };
  // 启动轮播
  const startSlide = () => {
    stopSlide();
    if (allImagesRef.current.length <= 1) return;
    slideTimer.current = setInterval(() => {
      // 用 ref 里的**实时**长度取模：轮播启动后图片列表还可能被 loadImages 追加、
      // 或被图片管理面板整体替换，闭包里的旧长度会算出越界的 slideIdx（见 allImagesRef 注释）
      const len = allImagesRef.current.length;
      if (len <= 1) { stopSlide(); return; }
      setSlideIdx((prev) => (prev + 1) % len);
    }, 3000);
  };

  /** 将已有日期字符串解析为 dayjs，兼容多种旧格式 */
  const parseDateStr = (s: string | undefined): Dayjs | null => {
    if (!s) return null;
    // 尝试 YYYY-MM-DD, YYYY-MM, YYYY/MM/DD, YYYY/MM 等格式
    const d = dayjs(s, ['YYYY-MM-DD', 'YYYY-MM', 'YYYY/MM/DD', 'YYYY/MM', 'YYYY.M.D', 'YYYY.M', 'YYYY年M月D日', 'YYYY年M月'], true);
    return d.isValid() ? d : null;
  };
  const parseMonthStr = (s: string | undefined): Dayjs | null => {
    if (!s) return null;
    // 先过一遍 parseReleaseDate：兼容 "23/10" / "26.7" / "46138"（Excel 序列号）/ "2021年4月"
    // 这些 Excel 里的历史写法，否则严格模式下解析失败会让选择器变空
    const normalized = parseReleaseDate(s);
    const d = dayjs(normalized, ['YYYY-MM', 'YYYY/MM', 'YYYY.M', 'YYYY年M月', 'YYYY-MM-DD', 'YYYY/MM/DD', 'YYYY'], true);
    return d.isValid() ? d : null;
  };

  /**
   * 观看时间不能选到未来（首刷时间同理）。
   * 上映年月改用「年 + 月」两个下拉（见 RELEASE_YEAR_OPTIONS），
   * 因为 antd 的月份面板可以继续下钻到「年代面板」（1990-1999 … 2100-2109），
   * 那个面板既没意义又吓人。
   */
  const disabledFutureDay = (d: Dayjs) =>
    d.isBefore(dayjs('1949-01-01'), 'day') || d.isAfter(dayjs(), 'day');

  useEffect(() => {
    if (anime) {
      setScores([...anime.scores]);
      setReview(anime.review || '');
      setWatchCount(normalizeWatchCount(anime.reviewMeta?.watchCount));
      setTags([...anime.tags]);
      setCharacters([...(anime.characters || [])]);
      setCharInput('');
      setDimReviews(anime.dimensionReviews || []);
      setCategory(anime.category);
      setEditingDimReview(null);
      setEditing(false); // 每次打开默认查看模式
      setSliderDim(null);
      // 换条目/重开面板时把排名浮层也收掉：否则会带着上一部番悬停的维度继续显示
      if (hoverLeaveTimerRef.current) { clearTimeout(hoverLeaveTimerRef.current); hoverLeaveTimerRef.current = null; }
      setHoveredDim(null);
      setRankingVisible(false);
      setAiAnalysisResult(null);
      setAiAnalysisError(null);
      setAutoTagResult(null);
      setEditTitle(anime.title);
      setEditReleaseDate(parseMonthStr(anime.releaseDate));
      setEditWatchDate(parseDateStr(anime.watchDate || anime.createdAt));
      setEditBgmScore(anime.bangumiScore);
      setEditAnilistScore(anime.aniListScore);
      setEditStudio(anime.studio || '');
      setEditFrameCount(anime.frameCount);
      setEditSearchAlias(anime.searchAlias || '');
      setEditBangumiId(anime.bangumiId);
      setEditEpisodes(anime.episodes);
      setEditCurrentEpisode(anime.currentEpisode);
      setTemplateId(anime.templateId);
      setCustomFields(anime.customFields || {});
      setLink(anime.link || '');
      // 同步设置海报 URL（确保 View Transition 打开时 img 立即可用）
      setPosterUrl(anime.posterUrl || '');
      setAllImages(anime.posterUrl ? [anime.posterUrl] : []);
      // 异步加载本地存储的图片，追加到列表
      loadImages(anime.title).then(stored => {
        const storedUrls = stored.map((img) => img.dataUrl);
        setAllImages((prev) => {
          // 去重：过滤掉已在列表中的 URL
          const existing = new Set(prev);
          const newUrls = storedUrls.filter(u => !existing.has(u));
          return [...prev, ...newUrls];
        });
        // 轮播由上面的 allImages.length effect 统一启停，这里不再手动 startSlide
      });
      setSlideIdx(0);
      stopSlide();
      // 加载保存的海报焦点位置
      const positions = loadPosterPositions();
      if (positions[anime.id]) {
        setPosX(positions[anime.id].x);
        setPosY(positions[anime.id].y);
        curPos.current = { x: positions[anime.id].x, y: positions[anime.id].y };
      } else {
        // 没有为该条目单独拖过位置 → 用所属模板的默认焦点。
        // 角色立绘是全身竖图（实测 504×1440，宽高比 0.35），而容器是 0.5，
        // object-fit:cover + 居中会把顶部约 15% 裁掉 —— 脸正好在最上方，
        // 于是卡片和面板上只剩身子。角色模板因此把焦点设成 '50% 0%'。
        const focus = parsePosterFocus(getTemplate(anime.templateId).layoutConfig?.posterObjectPosition);
        setPosX(focus.x);
        setPosY(focus.y);
        curPos.current = { x: focus.x, y: focus.y };
      }
      // 无海报时懒加载（检查黑名单）
      const bl = loadPosterBlacklist();
      if (!anime.posterUrl && anime.title && !bl.has(anime.id)) {
        // 优先用检索名/日文名搜索：中文译名在 AniList 的命中率很低
        fetchPoster(anime.title, [anime.searchAlias, anime.titleJa].filter(Boolean) as string[]).then((url) => {
          if (url) {
            setPosterUrl(url);
            setAllImages((prev) => [url, ...prev]);
          }
        });
      }
    }
    return stopSlide;
  }, [anime]);

  // editMode 时自动进入编辑状态（用于新增后直接编辑）
  useEffect(() => {
    if (open && editMode && anime) {
      setEditing(true);
    }
  }, [open, editMode, anime]);

  // 切换评分模板时：保留同名维度分数，新维度初始化为 0，旧维度丢弃
  useEffect(() => {
    if (!templateId) return;
    const t = getTemplate(templateId);
    if (!t) return;
    const newKeys = t.dimensions.map((d) => d.key);
    setScores((prev) => {
      const prevMap = new Map(prev.map((s) => [s.dimensionKey, s.score]));
      return newKeys.map((key) => ({
        dimensionKey: key,
        score: prevMap.get(key) ?? 0,
      }));
    });
  }, [templateId]);

  // 轮播翻页
  const prevSlide = () => { stopSlide(); setSlideIdx((p) => (p - 1 + allImages.length) % allImages.length); };
  const nextSlide = () => { stopSlide(); setSlideIdx((p) => (p + 1) % allImages.length); };

  // 海报拖拽（用 ref 跟踪实时位置，避免 state 异步问题）
  const handlePosterMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    setDragging(true);
    dragStart.current = { x: e.clientX, y: e.clientY, px: curPos.current.x, py: curPos.current.y };
  };
  const handlePosterMouseMove = (e: React.MouseEvent) => {
    if (!dragStart.current.x) return; // 未在拖拽
    const dx = e.clientX - dragStart.current.x;
    const dy = e.clientY - dragStart.current.y;
    const nx = Math.round(Math.max(0, Math.min(100, dragStart.current.px + dx)));
    const ny = Math.round(Math.max(0, Math.min(100, dragStart.current.py + dy)));
    curPos.current = { x: nx, y: ny };
    setPosX(nx);
    setPosY(ny);
  };
  const handlePosterMouseUp = () => {
    if (!dragStart.current.x) return;
    dragStart.current.x = 0; // 标记拖拽结束
    setDragging(false);
    if (anime) savePosterPosition(anime.id, curPos.current.x, curPos.current.y);
  };


  /**
   * 计算总评（使用当前选中模板的维度和权重）。
   *
   * ⚠️ 这里不能写 `templateId ? getTemplate(templateId) : null`。
   *
   * 番剧条目的 templateId 是 **undefined**（默认模板的条目不写模板ID），那样写会让
   * t 变成 null，再被 `|| DEFAULT_DIMENSIONS` 兜到**代码里硬编码的维度权重**上，
   * 于是用户在「维度管理」里改过的权重在这里被整个忽略 —— 表现就是
   * 同一部番：卡片按用户权重显示一个总评、详情面板按默认权重显示另一个。
   * 维度来源统一交给 getTemplateDimensions（内部 getTemplate 会回退用户默认模板）。
   *
   * equalWeightFallback: false 保留本面板既有显示语义：模板里一个正权重维度都没有时
   * 显示「-」，不像卡片/侧栏那样退化成等权平均。正常模板下两边完全一致。
   */
  const overallScore = useMemo(() => {
    const value = calcEntryOverall(
      { scores, templateId },
      getTemplateDimensions,
      { equalWeightFallback: false },
    );
    return value > 0 ? fmt2(value, '-') : '-';
  }, [scores, templateId]);

  // 更新维度分数（统一收敛到两位小数，杜绝 7.500000000000001 这类浮点噪声）
  const handleScoreChange = (dimKey: string, value: number | null) => {
    const next = value === null || value === undefined ? 0 : round2(value);
    setScores((prev) => {
      const existing = prev.find((s) => s.dimensionKey === dimKey);
      if (existing) return prev.map((s) => s.dimensionKey === dimKey ? { ...s, score: next } : s);
      return [...prev, { dimensionKey: dimKey, score: next }];
    });
  };

  const getScore = (dimKey: string): number =>
    scores.find((s) => s.dimensionKey === dimKey)?.score ?? 0;

  /** 中英文宽度感知的右填充：中文算 2 宽，ASCII 算 1 宽 */
  const padRight = (text: string, targetWidth: number): string => {
    let w = 0;
    for (const ch of text) {
      w += /[一-鿿　-〿＀-￯]/.test(ch) ? 2 : 1;
    }
    const pad = Math.max(0, targetWidth * 2 - w);
    return text + ' '.repeat(pad);
  };

  /** 将全部维度评分+专项评价按模板批量插入全局评价底部 */
  const importAllDimsToReview = () => {
    const tid = templateId;
    const t = tid ? getTemplate(tid) : null;
    const templateDims = t?.dimensions || DEFAULT_DIMENSIONS;
    const lines: string[] = [];

    // 总评（首行）
    const overallScoreVal = scores.find((sc) => sc.dimensionKey === 'overall')?.score;
    const overallScoreStr = formatScore(overallScoreVal);
    lines.push(`${padRight('总评', 4)} ${overallScoreStr.padStart(5)}`);

    for (const dim of templateDims) {
      if (dim.key === 'overall') continue;
      const s = scores.find((sc) => sc.dimensionKey === dim.key);
      const rawScore = s?.score ?? 0;
      const scoreStr = formatScore(rawScore);
      const dimReview = dimReviews.find((r) => r.dimensionKey === dim.key)?.content || '';
      lines.push(`${padRight(dim.label, 4)} ${scoreStr.padStart(5)}  ${dimReview}`);
    }
    if (lines.length === 0) return;
    setReview((prev) => {
      const trimmed = prev.trimEnd();
      return trimmed ? `${trimmed}\n${lines.join('\n')}` : lines.join('\n');
    });
    message.success(`已导入 ${lines.length} 个维度评分到评价`);
  };

  // ── 可选标签：从全部番剧中收集，排除已在当前番剧的，按使用次数排序 ──
  const availableTags = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const a of allAnime) {
      for (const t of a.tags) {
        counts[t.name] = (counts[t.name] || 0) + 1;
      }
    }
    const currentNames = new Set(tags.map((t) => t.name));
    return Object.entries(counts)
      .filter(([name]) => !currentNames.has(name))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'));
  }, [allAnime, tags]);

  // Tag 操作
  const toggleTag = (idx: number) => {
    setTags((prev) => prev.map((t, i) => i === idx ? { ...t, highlighted: !t.highlighted } : t));
  };

  const addTag = () => {
    const name = tagInput.trim();
    if (name) {
      // 有输入内容 → 直接添加
      if (tags.some((t) => t.name === name)) { message.warning('标签已存在'); return; }
      setTags((prev) => [...prev, { name, highlighted: true }]);
      setTagInput('');
    } else {
      // 无输入 → 弹出标签选择器
      setShowTagPicker(!showTagPicker);
    }
  };

  /** 从标签选择器中点选标签 */
  const selectTagFromPicker = (name: string) => {
    if (tags.some((t) => t.name === name)) { message.warning('标签已存在'); return; }
    setTags((prev) => [...prev, { name, highlighted: true }]);
    setShowTagPicker(false);
  };

  const removeTag = (idx: number) => {
    setTags((prev) => prev.filter((_, i) => i !== idx));
  };

  /** 添加角色名（最多 4 个 —— Excel 只有 AA/AD/AG/AJ 四列） */
  const MAX_CHARACTER_SLOTS = 4;
  const addCharacter = () => {
    const name = charInput.trim();
    if (!name) return;
    if (characters.includes(name)) { setCharInput(''); return; }
    if (characters.length >= MAX_CHARACTER_SLOTS) {
      message.warning(`最多记录 ${MAX_CHARACTER_SLOTS} 个角色（Excel 只有 4 列角色名）`);
      return;
    }
    setCharacters((prev) => [...prev, name]);
    setCharInput('');
  };
  const removeCharacter = (idx: number) => {
    setCharacters((prev) => prev.filter((_, i) => i !== idx));
  };

  // 维度专项评价
  const getDimReview = (dimKey: string): string =>
    dimReviews.find((r) => r.dimensionKey === dimKey)?.content || '';

  const setDimReview = (dimKey: string, content: string) => {
    setDimReviews((prev) => {
      const existing = prev.find((r) => r.dimensionKey === dimKey);
      if (existing) return prev.map((r) => r.dimensionKey === dimKey ? { ...r, content } : r);
      return [...prev, { dimensionKey: dimKey, content }];
    });
  };

  /**
   * 老评价（从没记录过写作时间）的兜底时间：观看日中午 12 点。
   * 用它补录，界面上会标成「约 ...（按观看日补录）」，不会被当成真实记录。
   */
  const reviewFallback = reviewFallbackTime(anime?.watchDate || anime?.createdAt);

  // 保存
  const handleSave = async () => {
    setSaving(true);
    try {
      /**
       * 评价的时间线：用上一版正文做锚点对齐，只有真正新增的段落才打当前时间。
       * 老条目按观看日 12 点补录（标记为估算），而不是整篇打上"今天"。
       */
      const segments = alignReviewSegments({
        prevReview: anime?.review || '',
        prevTimeline: anime?.reviewMeta?.timeline,
        newReview: review,
        now: nowReviewTime(),
        fallbackTime: reviewFallback,
      });
      const nextMeta: ReviewMeta = { v: 1 };
      if (watchCount > 1) nextMeta.watchCount = watchCount;
      if (segments.length > 0) nextMeta.timeline = { snapshot: review, segments };

      await onSave({
        ...anime!,
        title: editTitle.trim() || anime!.title,
        scores, review, reviewMeta: nextMeta, tags, dimensionReviews: dimReviews, category, posterUrl,
        characters,
        templateId, customFields: Object.keys(customFields).length > 0 ? customFields : undefined,
        link: link.trim() || undefined,
        releaseDate: editReleaseDate ? editReleaseDate.format('YYYY-MM') : undefined,
        watchDate: editWatchDate ? editWatchDate.format('YYYY-MM-DD') : undefined,
        // 同步 createdAt 到观看时间，确保时间轴能正确显示
        createdAt: editWatchDate ? editWatchDate.format('YYYY-MM-DD') : anime!.createdAt,
        bangumiScore: editBgmScore,
        aniListScore: editAnilistScore,
        studio: editStudio || undefined,
        frameCount: editFrameCount,
        episodes: editEpisodes,
        currentEpisode: editCurrentEpisode,
        searchAlias: editSearchAlias || undefined,
        bangumiId: editBangumiId,
      });
      message.success('已保存到 Excel');
      setEditing(false);
    } catch (e) {
      message.error('保存失败：' + (e instanceof Error ? e.message : '未知错误'));
    } finally {
      setSaving(false);
    }
  };

  /**
   * 阅读态在时间气泡里改备注（「二刷」「剧透预警」）时直接写回 Excel，
   * 不必先进编辑模式。只动「评价元数据」这一格，其余字段按当前 anime 原样带回。
   *
   * 老评价还没有时间线：按兜底时间（观看日中午）现造一份，
   * 否则气泡里的输入框看起来能写、写完却什么都不发生。
   */
  const handleSegmentNoteChange = async (index: number, note: string) => {
    if (!anime) return;
    const timeline = anime.reviewMeta?.timeline;

    const nextTimeline: ReviewTimeline = timeline
      ? {
          ...timeline,
          segments: timeline.segments.map((s, i) => (i === index ? { ...s, note: note || undefined } : s)),
        }
      : {
          snapshot: anime.review || '',
          segments: splitReviewParagraphs(anime.review || '').map((p, i) => ({
            anchor: reviewAnchor(p),
            ...(reviewFallback ? { time: reviewFallback, estimated: true } : {}),
            ...(i === index && note ? { note } : {}),
          })),
        };

    try {
      await onSave({
        ...anime,
        reviewMeta: { ...anime.reviewMeta, v: 1, timeline: nextTimeline },
      }, true);
    } catch (e) {
      message.error('备注保存失败：' + (e instanceof Error ? e.message : '未知错误'));
    }
  };

  /** 拉起外部「张数计数器」（ZSJC）。没配程序路径时服务端会先找常见位置 */
  const handleLaunchCounter = async () => {
    setCounterLaunching(true);
    try {
      const result = await launchFrameCounter();
      if (result.ok) {
        message.success(`已启动张数计数器${result.exePath ? `：${result.exePath}` : ''}`);
      } else {
        message.warning(result.error || '启动失败：先到「设置 → 张数统计」指定程序路径');
      }
    } catch (e) {
      message.error('启动失败：' + (e instanceof Error ? e.message : '未知错误'));
    } finally {
      setCounterLaunching(false);
    }
  };

  /**
   * 采用一条检测记录：只把张数填进输入框。
   *
   * 和这个面板里别的字段一样是**暂存语义** —— 点「保存到 Excel」才真正写表。
   * 挑错一条记录时按「取消」就能回到原值，不会连带把评价之类的改动一起写出去。
   */
  const handleFrameRecordPicked = async (record: FrameStatRecord) => {
    setEditFrameCount(round2(frameCountFromRecord(record)));
    await frameStats.refreshState().catch(() => undefined);
  };

  // 当前模板的字段配置（依赖本地 templateId 以支持即时切换）
  const templateCfg: TemplateFieldConfig = useMemo(() => {
    try {
      const tid = templateId;
      const t = tid ? getTemplate(tid) : null;
      return t?.fieldConfig || { ...DEFAULT_FIELD_CONFIG, customFields: [] };
    } catch { return { ...DEFAULT_FIELD_CONFIG, customFields: [] }; }
  }, [templateId]);

  // 当前模板的分类标签
  const categoryLabels = useMemo(() => {
    try {
      const tid = templateId;
      const t = tid ? getTemplate(tid) : null;
      if (!t?.categoryLabels || Object.keys(t.categoryLabels).length === 0) return CATEGORY_CONFIG;
      const merged = { ...CATEGORY_CONFIG };
      for (const [k, v] of Object.entries(t.categoryLabels)) {
        if (v && merged[k as AnimeCategory]) merged[k as AnimeCategory] = { ...merged[k as AnimeCategory], label: v };
      }
      return merged;
    } catch { return CATEGORY_CONFIG; }
  }, [templateId]);

  // 当前模板的展示维度（依赖本地 templateId 以支持即时切换）
  const displayDims = useMemo(() => {
    const tid = templateId;
    const t = tid ? getTemplate(tid) : null;
    return (t?.dimensions || DEFAULT_DIMENSIONS).filter((d) => d.key !== 'overall');
  }, [templateId]);

  // 当前模板的布局配置（缺省使用默认布局）
  const templateLayout = useMemo(() => {
    const tid = templateId;
    const t = tid ? getTemplate(tid) : null;
    return t?.layoutConfig || DEFAULT_DETAIL_LAYOUT;
  }, [templateId]);

  // 打开面板 / 切换模板时同步布局配置
  useEffect(() => {
    setLayoutCfg(structuredClone(templateLayout));
  }, [templateLayout]);

  // 布局变更防抖持久化到模板（仅在编辑模式且有模板时）
  useEffect(() => {
    if (!editing || !templateId) return;
    if (layoutSaveTimer.current) clearTimeout(layoutSaveTimer.current);
    layoutSaveTimer.current = setTimeout(() => {
      // 比较当前配置与模板原始配置，避免无变更写入
      if (JSON.stringify(layoutCfg) === JSON.stringify(templateLayout)) return;
      updateTemplate(templateId, { layoutConfig: layoutCfg });
    }, 500);
    return () => { if (layoutSaveTimer.current) clearTimeout(layoutSaveTimer.current); };
  }, [layoutCfg, editing, templateId, templateLayout]);

  // ── 拖拽排序处理 ──
  const handleDragStart = (key: string, column: 'left' | 'right') => (e: React.DragEvent) => {
    e.dataTransfer.setData('text/plain', key);
    e.dataTransfer.effectAllowed = 'move';
    setDragKey(key);
    setDragOverKey(null);
  };

  const handleDragOver = (key: string, column: 'left' | 'right') => (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragKey && dragKey !== key) {
      setDragOverKey(key);
    }
  };

  const handleDrop = (targetKey: string, column: 'left' | 'right') => (e: React.DragEvent) => {
    e.preventDefault();
    const srcKey = e.dataTransfer.getData('text/plain');
    if (!srcKey || srcKey === targetKey) { setDragKey(null); setDragOverKey(null); return; }

    const orderKey = column === 'left' ? 'leftOrder' : 'rightOrder';
    const currentOrder = [...layoutCfg[orderKey]];
    const srcIdx = currentOrder.indexOf(srcKey);
    const tgtIdx = currentOrder.indexOf(targetKey);

    if (srcIdx === -1 || tgtIdx === -1) { setDragKey(null); setDragOverKey(null); return; }

    // 移动源 key 到目标位置
    currentOrder.splice(srcIdx, 1);
    const newTgtIdx = currentOrder.indexOf(targetKey);
    currentOrder.splice(newTgtIdx, 0, srcKey);

    setLayoutCfg((prev) => ({ ...prev, [orderKey]: currentOrder }));
    setDragKey(null);
    setDragOverKey(null);
  };

  const handleDragEnd = () => {
    setDragKey(null);
    setDragOverKey(null);
  };

  // 获取区块在排序数组中的 order 值（用于 CSS order）
  const getSectionOrder = (key: string, column: 'left' | 'right'): number => {
    const orderArr = column === 'left' ? layoutCfg.leftOrder : layoutCfg.rightOrder;
    const idx = orderArr.indexOf(key);
    return idx === -1 ? 99 : idx;
  };

  if (!anime) return null;

  // 角色卡：基本信息区从顶部挪到海报左侧（渲染于左栏最前，两列竖排）
  const isCharacterCard = templateId === CHARACTER_TEMPLATE_ID;
  const infoDescriptions = (
    <Descriptions size="small" column={isCharacterCard ? 2 : 4} style={{ marginBottom: 12 }}>
      {templateCfg.showReleaseDate && (
        <Descriptions.Item label="上映">
          {editing ? (
            <Space size={4}>
              <Select
                size="small"
                showSearch
                placeholder="年"
                style={{ width: 88 }}
                value={editReleaseDate ? editReleaseDate.year() : undefined}
                onChange={(y: number) => setEditReleaseDate(dayjs().year(y).month(editReleaseDate?.month() ?? 0).date(1))}
                options={RELEASE_YEAR_OPTIONS}
                optionFilterProp="label"
              />
              <Select
                size="small"
                placeholder="月"
                style={{ width: 76 }}
                disabled={!editReleaseDate}
                value={editReleaseDate ? editReleaseDate.month() : undefined}
                onChange={(m: number) => setEditReleaseDate((editReleaseDate ?? dayjs()).month(m).date(1))}
                options={MONTH_OPTIONS}
              />
            </Space>
          ) : (anime.releaseDate ? formatReleaseDateCn(anime.releaseDate) : '-')}
        </Descriptions.Item>
      )}
      <Descriptions.Item label={isCharacterCard ? '诞生时间' : '观看时间'}>
        {editing ? (
          <Space size={6}>
            <DatePicker
              size="small"
              value={editWatchDate}
              onChange={setEditWatchDate}
              format="YYYY-MM-DD"
              placeholder="选择观看日期"
              disabledDate={disabledFutureDay}
              style={{ width: 140 }}
              className="theme-datepicker"
            />
            {!isCharacterCard && (
              <Tooltip title="看过几遍。二刷及以后可以在评价里分段记录，时间会跟着段落走">
                <InputNumber
                  size="small"
                  min={1}
                  max={99}
                  step={1}
                  value={watchCount}
                  onChange={(v) => setWatchCount(normalizeWatchCount(v))}
                  style={{ width: 76 }}
                  addonAfter="刷"
                />
              </Tooltip>
            )}
          </Space>
        ) : (
          <Space size={6}>
            <span>{anime.watchDate || anime.createdAt || '-'}</span>
            {!isCharacterCard && watchCount > 1 && (
              <span className="review-watch-badge">{watchCount} 刷</span>
            )}
          </Space>
        )}
      </Descriptions.Item>
      {templateCfg.showBangumiId && (
        <Descriptions.Item label="Bangumi">
          {editing ? (
            <InputNumber size="small" min={0} max={15} step={0.1}
              value={editBgmScore != null ? round2(editBgmScore) : undefined}
              onChange={(v) => setEditBgmScore(v != null ? round2(v) : undefined)}
              style={{ width: 70 }} />
          ) : (anime.bangumiScore ? <span style={{ color: 'var(--brand-primary)', fontWeight: 600 }}>{formatScore(anime.bangumiScore)}</span> : '-')}
        </Descriptions.Item>
      )}
      {templateCfg.showAnilistScore && (
        <Descriptions.Item label="AniList">
          {editing ? (
            <InputNumber size="small" min={0} max={15} step={0.1}
              value={editAnilistScore != null ? round2(editAnilistScore) : undefined}
              onChange={(v) => setEditAnilistScore(v != null ? round2(v) : undefined)}
              style={{ width: 70 }} />
          ) : (anime.aniListScore ? <span style={{ color: 'var(--color-info)', fontWeight: 600 }}>{formatScore(anime.aniListScore)}</span> : '-')}
        </Descriptions.Item>
      )}
      {templateCfg.showStudio && (
        <Descriptions.Item label="制作组">
          {editing ? (
            <Input size="small" value={editStudio} onChange={(e) => setEditStudio(e.target.value)}
              placeholder="制作组" style={{ width: 120, background: 'var(--bg-primary)', borderColor: 'var(--border-primary)', color: 'var(--text-primary)' }} />
          ) : (anime.studio || '-')}
        </Descriptions.Item>
      )}
      {templateCfg.showFrameCount && (
        <Descriptions.Item label="张数">
          {editing ? (
            <InputNumber size="small" min={0} step={0.1}
              value={editFrameCount != null ? round2(editFrameCount) : undefined}
              onChange={(v) => setEditFrameCount(v != null ? round2(v) : undefined)}
              placeholder="分数" style={{ width: 90 }} />
          ) : (anime.frameCount ? <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{formatScore(anime.frameCount)}</span> : '-')}
        </Descriptions.Item>
      )}
      {/*
        张数检测入口：只在编辑模式出现，正好填在「张数」右边那格（原来空着）。
        两个动作对应外部的「张数计数器」：启动程序 / 把他的记录挂到本番。
        记录不进 Excel（只有张数进 G 列），详情存 frame-stats.json。
      */}
      {templateCfg.showFrameCount && editing && (
        <Descriptions.Item label="张数记录">
          <div className="frame-entry-row">
            <Tooltip title="拉起本机的「张数计数器」（ZSJC），实时统计窗口会浮在播放器上">
              <Button
                size="small"
                icon={<RocketOutlined />}
                loading={counterLaunching}
                onClick={() => { void handleLaunchCounter(); }}
              >
                启动计数器
              </Button>
            </Tooltip>
            <Tooltip
              title={latestFrameRecord ? (
                <span>
                  把计数器写出的记录挂到本番，张数填进左边的输入框（保存时才写 Excel）<br />
                  最近一条：{latestFrameRecord.name} · {fmtCels(latestFrameRecord.celsPerSecond)} 张/秒 · {fmtTime(latestFrameRecord.recordedAt)}
                </span>
              ) : '把计数器写出的记录挂到本番，并把张数填进左边的输入框（保存时才写 Excel）'}
            >
              <Button
                size="small"
                icon={<DatabaseOutlined />}
                onClick={() => setFramePickerOpen(true)}
              >
                {savedFrameEntry && savedFrameEntry.records.length > 0
                  ? `记录 ${savedFrameEntry.records.length} 条`
                  : '保存记录'}
              </Button>
            </Tooltip>
          </div>
        </Descriptions.Item>
      )}
      {templateCfg.showEpisodes && (
        <Descriptions.Item label="集数">
          {editing ? (
            <InputNumber size="small" min={0} step={1}
              value={editEpisodes} onChange={(v) => setEditEpisodes(v ?? undefined)}
              placeholder="总集数" style={{ width: 80 }} />
          ) : (anime.episodes ? <span>{anime.episodes} 集</span> : '-')}
        </Descriptions.Item>
      )}
      {/* 模板自定义字段 */}
      {(templateCfg.customFields || []).map((cf) => {
        // 角色卡"所属作品"：模糊搜索并多选绑定已有作品（'/' 分隔存储，可自由输入未收录作品）
        if (cf.key === 'char_source' && isCharacterCard) {
          const bound = String(customFields[cf.key] || '').split('/').filter(Boolean);
          return (
            <Descriptions.Item key={cf.key} label={cf.label}>
              {editing ? (
                <Select
                  mode="tags"
                  size="small"
                  value={bound}
                  onChange={(vals: string[]) => setCustomFields((prev) => ({ ...prev, [cf.key]: vals.join('/') }))}
                  options={sourceWorkOptions}
                  placeholder="搜索或输入作品名"
                  maxTagCount="responsive"
                  style={{ minWidth: 160, maxWidth: 260 }}
                />
              ) : (bound.length > 0 ? (
                <Space wrap size={[2, 2]}>
                  {bound.map((w) => {
                    // 能找到对应条目才做成可点的；记录里允许写未收录的作品
                    const target = resolveWorkEntry(w);
                    return (
                      <Tooltip key={w} title={target ? `打开《${target.title}》` : '库里没有对应作品卡'}>
                        <Tag
                          color={target ? 'blue' : undefined}
                          style={{
                            fontSize: 10,
                            margin: 0,
                            cursor: target ? 'pointer' : 'default',
                            opacity: target ? 1 : 0.55,
                          }}
                          onClick={target ? () => onNavigate?.(target) : undefined}
                        >
                          {w}
                        </Tag>
                      </Tooltip>
                    );
                  })}
                </Space>
              ) : '-')}
            </Descriptions.Item>
          );
        }
        return (
          <Descriptions.Item key={cf.key} label={cf.label}>
            {editing ? (
              cf.type === 'number' ? (
                <InputNumber size="small" step={1}
                  value={customFields[cf.key] ? Number(customFields[cf.key]) : undefined}
                  onChange={(v) => setCustomFields((prev) => ({ ...prev, [cf.key]: v ?? '' }))}
                  style={{ width: 90 }} />
              ) : cf.type === 'textarea' ? (
                // 详细人设这类长文本（实测 500~1500 字），单行 Input 没法编辑
                <Input.TextArea
                  size="small"
                  autoSize={{ minRows: 3, maxRows: 12 }}
                  value={String(customFields[cf.key] || '')}
                  onChange={(e) => setCustomFields((prev) => ({ ...prev, [cf.key]: e.target.value }))}
                  style={{ width: '100%', minWidth: 220, background: 'var(--bg-primary)', borderColor: 'var(--border-primary)', color: 'var(--text-primary)' }} />
              ) : (
                <Input size="small"
                  value={String(customFields[cf.key] || '')}
                  onChange={(e) => setCustomFields((prev) => ({ ...prev, [cf.key]: e.target.value }))}
                  style={{ width: 120, background: 'var(--bg-primary)', borderColor: 'var(--border-primary)', color: 'var(--text-primary)' }} />
              )
            ) : (customFields[cf.key] ? (
              cf.type === 'textarea' ? (
                <div style={{
                  color: 'var(--text-primary)',
                  whiteSpace: 'pre-wrap',
                  maxHeight: 220,
                  overflowY: 'auto',
                  fontSize: 12,
                  lineHeight: 1.6,
                }}>{String(customFields[cf.key])}</div>
              ) : <span style={{ color: 'var(--text-primary)' }}>{customFields[cf.key]}</span>
            ) : '-')}
          </Descriptions.Item>
        );
      })}
      {!isCharacterCard && (
        <Descriptions.Item label="分类">
          {editing ? (
            <Space size={8} align="center">
              <Select
                size="small"
                value={category}
                onChange={(v) => { setCategory(v); if (v !== 'watching') setEditCurrentEpisode(undefined); }}
                style={{ width: 80 }}
                options={Object.entries(categoryLabels).map(([key, cfg]) => ({ value: key, label: cfg.label }))}
              />
              {category === 'watching' && (
                <InputNumber
                  size="small" min={0} step={1}
                  value={editCurrentEpisode}
                  onChange={(v) => setEditCurrentEpisode(v ?? undefined)}
                  placeholder="集数"
                  style={{ width: 72 }}
                  addonAfter="集"
                />
              )}
            </Space>
          ) : (
            <span>
              {categoryLabels[category]?.label || category}
              {category === 'watching' && (anime.currentEpisode != null) && (
                <span style={{ color: 'var(--text-muted)', marginLeft: 6, fontSize: 12 }}>
                  第 {anime.currentEpisode} 集
                </span>
              )}
            </span>
          )}
        </Descriptions.Item>
      )}
      <Descriptions.Item label="评分模板">
        <Select
          size="small"
          value={templateId || 'default'}
          onChange={(v) => setTemplateId(v === 'default' ? undefined : v)}
          disabled={!editing}
          style={{ width: 120 }}
          options={loadTemplates().map((t) => ({ value: t.id, label: t.name }))}
        />
      </Descriptions.Item>
    </Descriptions>
  );

  return (
    <>
    <Modal
      title={
        editing ? (
          <div>
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Input value={editTitle} onChange={(e) => setEditTitle(e.target.value)}
                  style={{ fontSize: 23, fontWeight: 600, background: 'var(--bg-primary)', borderColor: 'var(--border-primary)', color: 'var(--text-primary)', width: 300 }} />
                <Input
                  size="small"
                  value={link}
                  onChange={(e) => setLink(e.target.value)}
                  placeholder="绑定链接（可选）"
                  style={{
                    width: 200, marginTop: 4,
                    background: 'var(--bg-primary)', borderColor: 'var(--border-primary)', color: 'var(--text-secondary)',
                    fontSize: 12,
                  }}
                />
                <Button
                  size="small"
                  icon={<SearchOutlined />}
                  loading={reSearching}
                  onClick={() => handleReSearch(false)}
                  style={{ background: 'var(--bg-quaternary)', borderColor: 'var(--border-primary)', color: 'var(--text-secondary)', fontSize: 11 }}
                >
                  重新检索
                </Button>
                <Button
                  size="small"
                  loading={reSearching}
                  onClick={() => handleReSearch(true)}
                  style={{ background: 'var(--bg-quaternary)', borderColor: 'var(--color-error)', color: 'var(--color-error)', fontSize: 11 }}
                  title="跳过缓存，强制从 API 重新获取"
                >
                  🔄 强制刷新
                </Button>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                {/* 删除放在编辑界面顶部右侧：卡片上的删除按钮只在「在看」分类下渲染，
                    条目被改到别的分类后就找不到入口；放在这里也明显更不容易误点 */}
                {anime && onDelete && (
                  <Popconfirm
                    title="删除这张卡？"
                    description="会连同 Excel 里对应的那一行数据一起删除"
                    okText="删除" cancelText="取消" okButtonProps={{ danger: true }}
                    onConfirm={() => onDelete(anime.id)}
                  >
                    <Button size="small" type="text" danger icon={<DeleteOutlined />}
                      style={{ fontSize: 11 }} title="删除该条目（含 Excel 数据）">
                      删除
                    </Button>
                  </Popconfirm>
                )}
                {/* BGM ID 角标 */}
                {editBangumiId && (
                  <a
                    href={`https://bgm.tv/subject/${editBangumiId}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      fontSize: 10, color: 'var(--brand-primary)', opacity: 0.6,
                      textDecoration: 'none', flexShrink: 0,
                      fontFamily: 'monospace',
                    }}
                    title="在 Bangumi 查看"
                  >
                    BGM #{editBangumiId}
                  </a>
                )}
                {/* 前/后番剧切换按钮 */}
                <div style={{ display: 'flex', gap: 2, marginLeft: 4, marginRight: 28 }}>
                  <Button
                    size="small"
                    type="text"
                    icon={<LeftOutlined />}
                    disabled={!prevAnime}
                    onClick={() => prevAnime && handleNavigate(prevAnime)}
                    title={prevAnime ? `上一个：${prevAnime.title}` : '已是第一部'}
                    style={{ color: prevAnime ? 'var(--text-primary)' : 'var(--border-primary)', fontSize: 12, minWidth: 28 }}
                  />
                  <Button
                    size="small"
                    type="text"
                    icon={<RightOutlined />}
                    disabled={!nextAnime}
                    onClick={() => nextAnime && handleNavigate(nextAnime)}
                    title={nextAnime ? `下一个：${nextAnime.title}` : '已是最后一部'}
                    style={{ color: nextAnime ? 'var(--text-primary)' : 'var(--border-primary)', fontSize: 12, minWidth: 28 }}
                  />
                </div>
              </div>
            </div>
            {/* 检索结果列表 */}
            {showReSearch && (
              <div style={{
                marginTop: 8, maxHeight: 200, overflowY: 'auto',
                background: 'var(--bg-primary)', border: '1px solid #30363d', borderRadius: 8,
              }}>
                {reSearchResults.length === 0 && !reSearching ? (
                  <div style={{ padding: 12, textAlign: 'center', color: 'var(--text-muted)', fontSize: 12 }}>
                    未找到结果
                  </div>
                ) : (
                  reSearchResults.map((item, i) => (
                    <div
                      key={i}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 8,
                        padding: '8px 12px',
                        borderBottom: i < reSearchResults.length - 1 ? '1px solid #21262d' : 'none',
                        transition: 'background 0.15s',
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--bg-secondary)'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                    >
                      {item.images?.small && (
                        <img src={item.images.small} alt=""
                          style={{ width: 40, height: 54, objectFit: 'cover', borderRadius: 4, flexShrink: 0 }} />
                      )}
                      <div
                        style={{ flex: 1, minWidth: 0 }}
                      >
                        <div
                      style={{ fontSize: 12, color: 'var(--text-primary)', fontWeight: 600 }}>
                          {item.name_cn || item.name}
                        </div>
                        {item.name_cn && item.name !== item.name_cn && (
                          <div
                      style={{ fontSize: 10, color: 'var(--text-secondary)', opacity: 0.7 }}>
                            {item.name}
                          </div>
                        )}
                        <div
                      style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 1 }}>
                          {item.air_date || ''} {item.rating?.score ? `· ${item.rating.score}分` : ''}
                          {item.id ? ` · ${item.source === 'anilist' ? 'AL' : 'BGM'}#${item.id}` : ''}
                          {(item as { searchTerm?: string }).searchTerm && (
                            <span style={{ color: '#2eaadc', marginLeft: 4 }}>
                              🔍「{(item as { searchTerm?: string }).searchTerm}」
                            </span>
                          )}
                        </div>
                      </div>
                      {/* 查看详情 Popover */}
                      <Popover
                        trigger="click"
                        placement="left"
                        content={
                          <div
                      style={{ maxWidth: 360, maxHeight: 400, overflowY: 'auto' }}>
                            {item.images?.large && (
                              <img
                                src={item.images.large}
                                alt=""
                                style={{
                                  width: '100%', maxHeight: 200, objectFit: 'cover',
                                  borderRadius: 6, marginBottom: 8,
                                }}
                              />
                            )}
                            <div
                      style={{ fontWeight: 600, fontSize: 14, color: 'var(--text-primary)', marginBottom: 2 }}>
                              {item.name_cn || item.name}
                            </div>
                            {item.name_cn && item.name !== item.name_cn && (
                              <div
                      style={{ fontSize: 11, color: 'var(--text-secondary)', marginBottom: 6 }}>
                                {item.name}
                              </div>
                            )}
                            <div
                      style={{ display: 'flex', gap: 12, marginBottom: 6, fontSize: 11, color: 'var(--text-secondary)' }}>
                              {item.air_date && <span>📅 {item.air_date}</span>}
                              {item.eps > 0 && <span>📺 {item.eps}集</span>}
                              {item.rating?.score > 0 && (
                                <span style={{ color: 'var(--brand-primary)', fontWeight: 600 }}>
                                  ⭐ {item.rating.score}
                                  {item.rating.total > 0 && ` (${item.rating.total}人)`}
                                </span>
                              )}
                            </div>
                            {item.summary && (
                              <Paragraph
                                ellipsis={{ rows: 8, expandable: true, symbol: '展开' }}
                                style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.7, marginBottom: 0 }}
                              >
                                {item.summary}
                              </Paragraph>
                            )}
                            <div
                      style={{ marginTop: 6, fontSize: 10, color: 'var(--text-muted)' }}>
                              来源：{item.source === 'anilist' ? 'AniList' : 'Bangumi'}
                              {item.id ? ` · #${item.id}` : ''}
                            </div>
                          </div>
                        }
                      >
                        <Button
                          size="small"
                          type="text"
                          onClick={(e) => e.stopPropagation()}
                          title="查看详细信息"
                          style={{
                            color: '#2eaadc', fontSize: 10, padding: '0 4px', flexShrink: 0,
                          }}
                        >
                          详情
                        </Button>
                      </Popover>
                      <Popover
                        trigger="click"
                        placement="bottomRight"
                        open={importItem?.id === item.id}
                        onOpenChange={(v) => {
                          if (v) {
                            setImportItem(item);
                            setImportChecks({
                              title: true, searchAlias: true, bgmScore: true,
                              poster: true, date: true, summary: true, bangumiId: true,
                            });
                          } else {
                            setImportItem(null);
                          }
                        }}
                        content={
                          <div
                      style={{ minWidth: 180 }}>
                            <div
                      style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>
                              选择导入项
                            </div>
                            <div
                      style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
                              <Checkbox checked={importChecks.title} onChange={(e) => setImportChecks((c) => ({ ...c, title: e.target.checked }))}>
                                <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>主标题</span>
                                <span style={{ fontSize: 10, color: 'var(--text-muted)', marginLeft: 4 }}>{item.name_cn || item.name}</span>
                              </Checkbox>
                              {item.name_cn && item.name !== item.name_cn && (
                                <Checkbox checked={importChecks.searchAlias} onChange={(e) => setImportChecks((c) => ({ ...c, searchAlias: e.target.checked }))}>
                                  <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>检索名</span>
                                  <span style={{ fontSize: 10, color: 'var(--text-muted)', marginLeft: 4 }}>{item.name}</span>
                                </Checkbox>
                              )}
                              {item.rating?.score > 0 && (
                                <Checkbox checked={importChecks.bgmScore} onChange={(e) => setImportChecks((c) => ({ ...c, bgmScore: e.target.checked }))}>
                                  <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>评分</span>
                                  <span style={{ fontSize: 10, color: 'var(--brand-primary)', marginLeft: 4 }}>{item.rating.score}分</span>
                                </Checkbox>
                              )}
                              {item.images?.large && (
                                <Checkbox checked={importChecks.poster} onChange={(e) => setImportChecks((c) => ({ ...c, poster: e.target.checked }))}>
                                  <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>海报图</span>
                                </Checkbox>
                              )}
                              {item.air_date && (
                                <Checkbox checked={importChecks.date} onChange={(e) => setImportChecks((c) => ({ ...c, date: e.target.checked }))}>
                                  <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>上映日期</span>
                                  <span style={{ fontSize: 10, color: 'var(--text-muted)', marginLeft: 4 }}>{item.air_date}</span>
                                </Checkbox>
                              )}
                              {item.summary && (
                                <Checkbox checked={importChecks.summary} onChange={(e) => setImportChecks((c) => ({ ...c, summary: e.target.checked }))}>
                                  <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>简介→评价</span>
                                </Checkbox>
                              )}
                              {item.id && item.source === 'bangumi' && (
                                <Checkbox checked={importChecks.bangumiId} onChange={(e) => setImportChecks((c) => ({ ...c, bangumiId: e.target.checked }))}>
                                  <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>BGM ID</span>
                                  <span style={{ fontSize: 10, color: 'var(--text-muted)', marginLeft: 4 }}>#{item.id}</span>
                                </Checkbox>
                              )}
                            </div>
                            <Button type="primary" block size="small" onClick={(e) => { e.stopPropagation(); doImport(); }}
                              style={{ background: 'var(--brand-primary)', borderColor: 'var(--brand-primary)', fontWeight: 600 }}>
                              确认导入
                            </Button>
                          </div>
                        }
                      >
                        <Button
                          size="small"
                          type="primary"
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            background: 'linear-gradient(135deg, #fb7299, #e85d8a)',
                            border: 'none', fontWeight: 600, fontSize: 12, flexShrink: 0,
                            padding: '2px 14px',
                          }}
                        >
                          导入
                        </Button>
                      </Popover>
                    </div>
                  ))
                )}
              </div>
            )}
            {/* 检索名编辑 */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
              <Input
                size="small"
                value={editSearchAlias}
                onChange={(e) => setEditSearchAlias(e.target.value)}
                placeholder="检索名（日文原名/别名）"
                style={{
                  width: 300, fontSize: 11,
                  background: 'var(--bg-primary)', borderColor: 'var(--border-primary)', color: 'var(--text-secondary)',
                }}
              />
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
            <div>
              {anime.link ? (
                <a href={anime.link} target="_blank" rel="noopener noreferrer"
                  style={{ fontSize: 23, fontWeight: 600, color: 'var(--text-primary)', textDecoration: 'none', borderBottom: '2px dashed #30363d' }}
                  title={`打开：${anime.link}`}>
                  {anime.title} 🔗
                </a>
              ) : (
                <span style={{ fontSize: 25, fontWeight: 600, letterSpacing: '-0.01em' }}>
                  {anime.title}
                </span>
              )}
              {/* 副标题：检索名或日文名 */}
              {(anime.searchAlias || anime.titleJa) && (
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', opacity: 0.7, marginTop: 2 }}>
                  {anime.searchAlias && anime.searchAlias.trim() !== anime.title.trim()
                    ? anime.searchAlias
                    : anime.titleJa || ''}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
              {/* BGM ID 角标 */}
              {anime.bangumiId && (
                <a
                  href={`https://bgm.tv/subject/${anime.bangumiId}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    fontSize: 10, color: 'var(--brand-primary)', opacity: 0.6,
                    textDecoration: 'none', flexShrink: 0,
                    fontFamily: 'monospace',
                  }}
                  title="在 Bangumi 查看"
                >
                  BGM #{anime.bangumiId}
                </a>
              )}
              {/* 前/后番剧切换按钮 */}
              <div style={{ display: 'flex', gap: 2, marginLeft: 4, marginRight: 28 }}>
                <Button
                  size="small"
                  type="text"
                  icon={<LeftOutlined />}
                  disabled={!prevAnime}
                  onClick={() => prevAnime && handleNavigate(prevAnime)}
                  title={prevAnime ? `上一个：${prevAnime.title}` : '已是第一部'}
                  style={{ color: prevAnime ? 'var(--text-primary)' : 'var(--border-primary)', fontSize: 12, minWidth: 28 }}
                />
                <Button
                  size="small"
                  type="text"
                  icon={<RightOutlined />}
                  disabled={!nextAnime}
                  onClick={() => nextAnime && handleNavigate(nextAnime)}
                  title={nextAnime ? `下一个：${nextAnime.title}` : '已是最后一部'}
                  style={{ color: nextAnime ? 'var(--text-primary)' : 'var(--border-primary)', fontSize: 12, minWidth: 28 }}
                />
              </div>
            </div>
          </div>
        )
      }
      open={open}
      onCancel={onClose}
      width={1050}
      wrapClassName="anime-detail-modal"
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
            {editing ? '修改将直接写回 Excel 文件' : '点击「修改」进入编辑模式'}
          </span>
          <Space>
            {editing ? (
              <>
                <Button onClick={() => {
                  // 取消编辑：恢复原始值
                  if (anime) {
                    setEditTitle(anime.title);
                    setEditReleaseDate(parseMonthStr(anime.releaseDate));
                    setEditWatchDate(parseDateStr(anime.watchDate || anime.createdAt));
                    setEditBgmScore(anime.bangumiScore);
                    setEditAnilistScore(anime.aniListScore);
                    setEditStudio(anime.studio || '');
                    setEditFrameCount(anime.frameCount);
                    setEditEpisodes(anime.episodes);
                    setEditCurrentEpisode(anime.currentEpisode);
                    setEditSearchAlias(anime.searchAlias || '');
                    setEditBangumiId(anime.bangumiId);
                    setScores([...anime.scores]);
                    setReview(anime.review || '');
                    setWatchCount(normalizeWatchCount(anime.reviewMeta?.watchCount));
                    setTags([...anime.tags]);
                    setDimReviews(anime.dimensionReviews || []);
                    setCategory(anime.category);
                  }
                  setEditing(false);
                }}>取消</Button>
                <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={handleSave}>
                  保存到 Excel
                </Button>
              </>
            ) : (
              <Button type="primary" icon={<EditOutlined />} onClick={() => setEditing(true)}>
                修改
              </Button>
            )}
          </Space>
        </div>
      }
      {...((contentHidden || posterHidden)
        // FLIP 期间面板本体不做出现/消失动画，只保留遮罩的淡入淡出
        ? { transitionName: '' }
        : {})}
      styles={{
        body: {
          maxHeight: '75vh',
          overflowY: 'auto',
          opacity: contentHidden ? 0 : 1,
          transition: 'opacity 0.3s cubic-bezier(0.22, 1, 0.36, 1)',
        },
      }}
    >
      {/* ── 上部：基本信息（横向；角色卡时挪至左栏海报左侧） ── */}
      {!isCharacterCard && infoDescriptions}

      <div style={{ display: 'flex', gap: editing ? 4 : 24, minHeight: 600, position: 'relative' }}>
        {/* ── 左侧栏（宽度可拖动调整） ── */}
        <div style={{ flex: layoutCfg.leftRatio / (100 - layoutCfg.leftRatio), display: 'flex', flexDirection: 'column' }}>
          {/* 角色卡：基本信息显示在海报左侧（固定最前，不参与拖拽排序） */}
          {/* 角色语音播放条挂在基本信息下面：只在角色模板出现，且不占拖拽区块 */}
          {isCharacterCard && (
            <div style={{ order: -1 }}>
              {infoDescriptions}
              <CharacterVoiceBar
                characterName={anime.title}
                workTitle={String((anime.customFields || {}).char_source ?? '')}
              />
            </div>
          )}
          {/* 雷达图（上方） */}
          <div
            data-section-key="radar"
            style={{
              order: getSectionOrder('radar', 'left'),
              border: dragOverKey === 'radar' ? '2px dashed #fb7299' : '2px solid transparent',
              borderRadius: dragOverKey === 'radar' ? 8 : 0,
              padding: editing ? 4 : 0,
              transition: 'border 0.15s, border-radius 0.15s',
            }}
            onDragOver={editing ? handleDragOver('radar', 'left') : undefined}
            onDrop={editing ? handleDrop('radar', 'left') : undefined}
          >
            {editing && (
              <div draggable onDragStart={handleDragStart('radar', 'left')} onDragEnd={handleDragEnd}
                style={{ cursor: 'grab', color: 'var(--text-muted)', fontSize: 14, textAlign: 'center', padding: '1px 0', userSelect: 'none', lineHeight: 1 }}>
                ⠿
              </div>
            )}
            <div style={{ position: 'relative', height: 300, marginBottom: editing ? 0 : 14 }}>
              <RadarChart
                key={radarKey}
                anime={liveAnime || anime}
                allAnime={radarAnimeList}
                templateId={templateId}
                radarMode={radarMode}
                radarMin={radarMin}
              />

              {/* ── 维度排名浮层（悬停维度评分时在雷达图左右浮现） ── */}
              {nearbyRanking && (
                <>
                  {/* 左侧：分数更高的近 20 项 */}
                  {nearbyRanking.higher.length > 0 && (
                    <div
                      ref={higherPanelRef}
                      onMouseEnter={() => { if (hoverLeaveTimerRef.current) { clearTimeout(hoverLeaveTimerRef.current); hoverLeaveTimerRef.current = null; } }}
                      onMouseLeave={handleDimLeave}
                      style={{
                      position: 'absolute', left: 0, top: 0, bottom: 0,
                      width: 148, overflowY: 'auto',
                      opacity: rankingVisible ? 1 : 0,
                      transition: 'opacity 0.35s',
                      pointerEvents: rankingVisible ? 'auto' : 'none',
                      zIndex: 5,
                      background: 'rgba(22, 27, 34, 0.92)',
                      backdropFilter: 'blur(6px)',
                      borderRadius: '8px 0 0 8px',
                      borderRight: '1px solid var(--border-primary)',
                      padding: '4px 6px',
                      display: 'flex', flexDirection: 'column', gap: 2,
                    }}>
                      <div
                      style={{ fontSize: 10, color: 'var(--text-muted)', textAlign: 'center', padding: '2px 0 4px', borderBottom: '1px solid var(--border-primary)' }}>
                        更高 ↑ {nearbyRanking.higher.length} 项
                      </div>
                      {nearbyRanking.higher.map(({ entry, score }) => (
                        <div key={entry.id}
                          onClick={(e) => { e.stopPropagation(); handleRankingClick(entry); }}
                          title={`${entry.title} — ${formatScore(score)}`}
                          style={{
                            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                            padding: '2px 6px', borderRadius: 4, cursor: 'pointer',
                            fontSize: 11, color: 'var(--text-secondary)',
                            background: 'transparent',
                            border: '1px solid transparent',
                            transition: 'all 0.15s',
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.background = 'var(--bg-quaternary)';
                            e.currentTarget.style.borderColor = 'var(--brand-primary)';
                            e.currentTarget.style.color = 'var(--text-primary)';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.background = 'transparent';
                            e.currentTarget.style.borderColor = 'transparent';
                            e.currentTarget.style.color = 'var(--text-secondary)';
                          }}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, marginRight: 4 }}>{entry.title}</span>
                          <span style={{ fontWeight: 600, color: 'var(--brand-primary)', flexShrink: 0 }}>{formatScore(score)}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* 右侧：分数更低的近 20 项 */}
                  {nearbyRanking.lower.length > 0 && (
                    <div
                      onMouseEnter={() => { if (hoverLeaveTimerRef.current) { clearTimeout(hoverLeaveTimerRef.current); hoverLeaveTimerRef.current = null; } }}
                      onMouseLeave={handleDimLeave}
                      style={{
                      position: 'absolute', right: 0, top: 0, bottom: 0,
                      width: 148, overflowY: 'auto',
                      opacity: rankingVisible ? 1 : 0,
                      transition: 'opacity 0.35s',
                      pointerEvents: rankingVisible ? 'auto' : 'none',
                      zIndex: 5,
                      background: 'rgba(22, 27, 34, 0.92)',
                      backdropFilter: 'blur(6px)',
                      borderRadius: '0 8px 8px 0',
                      borderLeft: '1px solid var(--border-primary)',
                      padding: '4px 6px',
                      display: 'flex', flexDirection: 'column', gap: 2,
                    }}>
                      <div
                      style={{ fontSize: 10, color: 'var(--text-muted)', textAlign: 'center', padding: '2px 0 4px', borderBottom: '1px solid var(--border-primary)' }}>
                        更低 ↓ {nearbyRanking.lower.length} 项
                      </div>
                      {nearbyRanking.lower.map(({ entry, score }) => (
                        <div key={entry.id}
                          onClick={(e) => { e.stopPropagation(); handleRankingClick(entry); }}
                          title={`${entry.title} — ${formatScore(score)}`}
                          style={{
                            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                            padding: '2px 6px', borderRadius: 4, cursor: 'pointer',
                            fontSize: 11, color: 'var(--text-secondary)',
                            background: 'transparent',
                            border: '1px solid transparent',
                            transition: 'all 0.15s',
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.background = 'var(--bg-quaternary)';
                            e.currentTarget.style.borderColor = 'var(--brand-primary)';
                            e.currentTarget.style.color = 'var(--text-primary)';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.background = 'transparent';
                            e.currentTarget.style.borderColor = 'transparent';
                            e.currentTarget.style.color = 'var(--text-secondary)';
                          }}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, marginRight: 4 }}>{entry.title}</span>
                          <span style={{ fontWeight: 600, color: 'var(--brand-primary)', flexShrink: 0 }}>{formatScore(score)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* 维度评分编辑 */}
          <div
            data-section-key="scores"
            style={{
              order: getSectionOrder('scores', 'left'),
              border: dragOverKey === 'scores' ? '2px dashed #fb7299' : '2px solid transparent',
              borderRadius: dragOverKey === 'scores' ? 8 : 0,
              padding: editing ? 4 : 0,
              marginBottom: 10,
              transition: 'border 0.15s, border-radius 0.15s',
            }}
            onDragOver={editing ? handleDragOver('scores', 'left') : undefined}
            onDrop={editing ? handleDrop('scores', 'left') : undefined}
          >
            {editing && (
              <div draggable onDragStart={handleDragStart('scores', 'left')} onDragEnd={handleDragEnd}
                style={{ cursor: 'grab', color: 'var(--text-muted)', fontSize: 14, textAlign: 'center', padding: '1px 0', userSelect: 'none', lineHeight: 1 }}>
                ⠿
              </div>
            )}
            <span style={{ fontWeight: 600, fontSize: 14, display: 'block', marginBottom: 6 }}>
              📊 维度评分
              <span style={{ fontSize: 16, fontWeight: 700, color: 'var(--brand-primary)', marginLeft: 12 }}>总评 {overallScore}</span>
              {editing && (
                <Tooltip title="将全部维度评分+专项评价按模板导入到评价底部">
                  <Button size="small" type="text" icon={<ImportOutlined />}
                    onClick={importAllDimsToReview}
                    style={{ color: 'var(--text-secondary)', marginLeft: 8, fontSize: 12 }}>
                    导入评价
                  </Button>
                </Tooltip>
              )}
            </span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '6px 14px' }}>
              {displayDims.map((dim) => {
                const score = getScore(dim.key);
                const hasReview = getDimReview(dim.key);
                const isSliderActive = sliderDim === dim.key;
                /**
                 * 「音声」这一格兼做音乐入口：♪ 直接写在标签里、标签固定宽，
                 * 不再另起一个图标节点 —— 之前那版图标会把这格的输入框整体右移 16px，
                 * 八格里唯独它错位，看着像没对齐。
                 */
                const isMusicEntry = dim.key === 'audio' && !!onOpenMusic;
                return (
                  <div
                    key={dim.key}
                    onMouseEnter={() => handleDimEnter(dim.key)}
                    onMouseLeave={handleDimLeave}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 6, minWidth: 0,
                      padding: '3px 6px', borderRadius: 6,
                      background: isSliderActive ? 'rgba(251,114,153,0.08)' : 'transparent',
                      border: isSliderActive ? '1px solid rgba(251,114,153,0.2)' : '1px solid transparent',
                      transition: 'background 0.15s, border 0.15s',
                    }}
                  >
                    <Tooltip title={isMusicEntry
                      ? `${dim.description} · 点一下挑歌 / 播放已绑定的音乐`
                      : dim.description}>
                      <span
                        data-music-entry={isMusicEntry ? 'detail' : undefined}
                        onClick={isMusicEntry
                          ? (e) => { e.stopPropagation(); if (anime) onOpenMusic!(anime); }
                          : undefined}
                        onMouseEnter={isMusicEntry
                          ? (e) => { e.currentTarget.style.color = 'var(--brand-primary)'; }
                          : undefined}
                        onMouseLeave={isMusicEntry
                          ? (e) => { e.currentTarget.style.color = 'var(--text-primary)'; }
                          : undefined}
                        style={{
                          flex: '0 0 54px', width: 54, textAlign: 'right',
                          fontSize: 12, color: 'var(--text-primary)',
                          cursor: isMusicEntry ? 'pointer' : 'help',
                          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                        }}
                      >
                        {isMusicEntry ? '♪ ' : ''}{dim.label}
                      </span>
                    </Tooltip>
                    <InputNumber size="small" min={0} max={15}
                      step={dim.key === 'vibe' ? 0.01 : 0.1}
                      value={score ? round2(score) : null} onChange={(v) => handleScoreChange(dim.key, v)}
                      disabled={!editing}
                      /*
                       * antd 会按 step 的小数位数补零：step=0.1 的维度把整数显示成
                       * 「9.0」，step=0.01 的「电波」把 6.9 显示成「6.90」——
                       * 同一排里 8.5 / 9.0 / 6.90 混排。只读态统一走 fmt2（最多两位、
                       * 不补零）；编辑态交回 antd，否则用户输入「9.」会被立刻改写成「9」。
                       */
                      formatter={editing ? undefined : (v) => {
                        if (v === undefined || v === null) return '';
                        const n = Number(v);
                        return Number.isFinite(n) ? fmt2(n) : String(v);
                      }}
                      onFocus={() => {
                        if (!editing) return;
                        // 聚焦即视为「正在调这一维」：打开滑条，同时把临近榜定位到这一维，
                        // 这样拖滑条时榜单和雷达图都能实时跟着变
                        if (hoverLeaveTimerRef.current) { clearTimeout(hoverLeaveTimerRef.current); hoverLeaveTimerRef.current = null; }
                        setSliderDim(dim.key);
                        setHoveredDim({ key: dim.key });
                        setRankingVisible(true);
                      }}
                      style={{
                        // 八格同宽：以前「电波」单独给 64px，同一排里会突出一截
                        flex: '0 0 62px', width: 62,
                        borderColor: isSliderActive ? 'var(--brand-primary)' : undefined,
                      }} placeholder="0" />
                    {editing && (
                      <span onClick={(e) => { e.stopPropagation(); setEditingDimReview(editingDimReview === dim.key ? null : dim.key); }}
                        style={{ cursor: 'pointer', color: hasReview ? 'var(--brand-primary)' : 'var(--text-muted)', fontSize: 12 }}>
                        <EditOutlined />
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            {/* 拖拽滑条（选中维度后出现） */}
            {sliderDim && editing && (
              <ScoreSlider
                dimKey={sliderDim}
                score={getScore(sliderDim)}
                dimLabel={DIMENSION_LABEL_MAP[sliderDim] || sliderDim}
                isVibe={sliderDim === 'vibe'}
                onChange={(v) => handleScoreChange(sliderDim, v)}
                onClose={() => {
                  setSliderDim(null);
                  // 滑条收掉后浮层也收（用户若还在维度区，重新 hover 会再弹出来）
                  setHoveredDim(null);
                  setRankingVisible(false);
                }}
                sliderRef={sliderRef}
              />
            )}

            {/* 深度分析按钮（编辑模式；角色卡不需要 AI 深度分析） */}
            {editing && templateId !== CHARACTER_TEMPLATE_ID && (
              <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid #21262d' }}>
                <Button
                  icon={<ThunderboltOutlined />}
                  onClick={handleAIAnalysis}
                  loading={aiAnalysisLoading}
                  size="small"
                  style={{
                    background: 'linear-gradient(135deg, rgba(251,114,153,0.15), rgba(251,114,153,0.04))',
                    borderColor: 'rgba(251,114,153,0.25)',
                    color: 'var(--brand-primary)',
                    fontWeight: 600,
                    fontSize: 12,
                  }}
                >
                  🤖 深度分析
                </Button>
                <span style={{ fontSize: 10, color: 'var(--text-muted)', marginLeft: 8 }}>
                  AI 分析这部番为什么打动你（约 800 token / ¥0.002）
                </span>

                {/* 错误提示 */}
                {aiAnalysisError && (
                  <div style={{ marginTop: 8, color: 'var(--color-error)', fontSize: 11 }}>
                    {aiAnalysisError}
                    <Button type="link" size="small" onClick={handleAIAnalysis}
                      style={{ color: 'var(--brand-primary)', fontSize: 11, padding: 0, marginLeft: 6 }}>
                      重试
                    </Button>
                  </div>
                )}

                {/* 分析结果 */}
                {aiAnalysisResult && (
                  <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {/* 核心吸引力 */}
                    {aiAnalysisResult.coreAppeal.length > 0 && (
                      <div>
                        <div
                      style={{ fontSize: 11, fontWeight: 600, color: 'var(--brand-primary)', marginBottom: 4 }}>
                          🎯 核心吸引力
                        </div>
                        {aiAnalysisResult.coreAppeal.map((item, i) => (
                          <div key={i} style={{
                            background: 'var(--bg-secondary)', border: '1px solid #30363d',
                            borderRadius: 6, padding: '8px 12px', marginBottom: 4,
                          }}>
                            <div
                      style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>{item.aspect}</span>
                              <Tag color="pink" style={{ fontSize: 9, lineHeight: '16px', margin: 0 }}>
                                {Math.round(item.confidence * 100)}%
                              </Tag>
                            </div>
                            <div
                      style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.5 }}>{item.evidence}</div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* 电波模式 */}
                    {aiAnalysisResult.vibePattern && (
                      <div
                      style={{
                        background: 'linear-gradient(135deg, rgba(0,161,214,0.08), rgba(0,161,214,0.02))',
                        border: '1px solid rgba(0,161,214,0.12)',
                        borderRadius: 6, padding: '8px 12px',
                      }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-info)' }}>📡 电波模式：</span>
                        <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{aiAnalysisResult.vibePattern}</span>
                      </div>
                    )}

                    {/* 社区差异 */}
                    {aiAnalysisResult.communityGap && aiAnalysisResult.communityGap !== '无社区对比数据' && (
                      <div
                      style={{
                        background: 'linear-gradient(135deg, rgba(255,179,71,0.08), rgba(255,179,71,0.02))',
                        border: '1px solid rgba(255,179,71,0.12)',
                        borderRadius: 6, padding: '8px 12px',
                      }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-warning)' }}>🌐 社区差异：</span>
                        <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{aiAnalysisResult.communityGap}</span>
                      </div>
                    )}

                    {/* 相似番剧 */}
                    {aiAnalysisResult.similarAnime.length > 0 && (
                      <div>
                        <div
                      style={{ fontSize: 11, fontWeight: 600, color: '#a371f7', marginBottom: 4 }}>
                          🔗 电波相近的番
                        </div>
                        {aiAnalysisResult.similarAnime.map((item, i) => (
                          <div key={i} style={{
                            fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.6,
                            padding: '2px 8px', borderLeft: '2px solid #a371f7', marginBottom: 3,
                          }}>
                            <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{item.title}</span> — {item.why}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 维度专项评价 */}
          {editingDimReview && (
            <div style={{ marginBottom: 10, padding: 8, background: 'var(--bg-tertiary)', borderRadius: 6, border: '1px solid #30363d' }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--brand-primary)', marginBottom: 4 }}>
                {DIMENSION_LABEL_MAP[editingDimReview] || editingDimReview} 专项评价
              </div>
              <TextArea value={getDimReview(editingDimReview)}
                onChange={(e) => setDimReview(editingDimReview, e.target.value)}
                placeholder="对该维度的专项评价…" rows={2}
                style={{ background: 'var(--bg-primary)', borderColor: 'var(--border-primary)', color: 'var(--text-primary)' }} />
            </div>
          )}

          {/* 全局评价 */}
          <div
            data-section-key="review"
            style={{
              order: getSectionOrder('review', 'left'),
              border: dragOverKey === 'review' ? '2px dashed #fb7299' : '2px solid transparent',
              borderRadius: dragOverKey === 'review' ? 8 : 0,
              padding: editing ? 4 : 0,
              transition: 'border 0.15s, border-radius 0.15s',
            }}
            onDragOver={editing ? handleDragOver('review', 'left') : undefined}
            onDrop={editing ? handleDrop('review', 'left') : undefined}
          >
            {editing && (
              <div draggable onDragStart={handleDragStart('review', 'left')} onDragEnd={handleDragEnd}
                style={{ cursor: 'grab', color: 'var(--text-muted)', fontSize: 14, textAlign: 'center', padding: '1px 0', userSelect: 'none', lineHeight: 1 }}>
                ⠿
              </div>
            )}
            <span style={{ fontWeight: 600, fontSize: 14, display: 'block', marginBottom: 6 }}>📝 评价</span>
            {editing ? (
              <>
                <TextArea value={review} onChange={(e) => setReview(e.target.value)}
                  placeholder="写下你对这部番的评价…多刷时另起一段，保存后每段会记下自己的写作时间"
                  rows={5}
                  style={{ background: 'var(--bg-tertiary)', borderColor: 'var(--border-primary)', color: 'var(--text-primary)' }} />
                {/* 老评价没有历史时间可补，第一次保存按观看日中午补录，说清楚免得以为没生效 */}
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                  {anime?.reviewMeta?.timeline
                    ? `已有 ${anime.reviewMeta.timeline.segments.length} 段记录了写作时间；改动保留原时间，新写的段落记当下`
                    : reviewFallback
                      ? `保存后，这篇老评价按观看日 ${reviewFallback.slice(0, 10)} 12:00 补录（界面上标「约」），之后新写的段落记当下`
                      : '保存后，新写的段落会记下写作时间'}
                </div>
              </>
            ) : anime?.review?.trim() ? (
              <div className="review-readonly">
                <ReviewTimelineView
                  review={anime.review}
                  timeline={anime.reviewMeta?.timeline}
                  prefs={reviewDisplayPrefs}
                  fallbackTime={reviewFallback}
                  onNoteChange={handleSegmentNoteChange}
                />
              </div>
            ) : (
              <div className="review-readonly review-readonly-empty">还没有写评价</div>
            )}
          </div>
        </div>

        {/* 分栏拖拽分隔条（仅编辑模式） */}
        {editing && (
          <div
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData('text/plain', 'divider');
              e.dataTransfer.effectAllowed = 'move';
              (e.currentTarget as HTMLElement).style.background = 'var(--brand-primary)';
            }}
            onDrag={(e) => {
              if (e.clientX === 0) return;
              const container = (e.currentTarget as HTMLElement).parentElement;
              if (!container) return;
              const rect = container.getBoundingClientRect();
              const pct = ((e.clientX - rect.left) / rect.width) * 100;
              setLayoutCfg((prev) => ({ ...prev, leftRatio: Math.round(Math.min(80, Math.max(30, pct))) }));
            }}
            onDragEnd={(e) => {
              (e.currentTarget as HTMLElement).style.background = '';
            }}
            style={{
              width: 12, cursor: 'col-resize', flexShrink: 0,
              background: colDividerDragging ? 'var(--brand-primary)' : 'transparent',
              borderRadius: 3, transition: 'background 0.15s',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = 'rgba(251,114,153,0.2)'; }}
            onMouseLeave={(e) => { if (!colDividerDragging) (e.currentTarget as HTMLElement).style.background = 'transparent'; }}
            onMouseDown={() => setColDividerDragging(true)}
            onMouseUp={() => setColDividerDragging(false)}
          >
            <div style={{ width: 3, height: 40, borderRadius: 2, background: 'rgba(251,114,153,0.4)' }} />
          </div>
        )}

        {/* ── 右侧栏：海报轮播 + 标签 ── */}
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {/* 海报轮播 */}
          <div
            data-section-key="poster"
            style={{
              order: getSectionOrder('poster', 'right'),
              border: dragOverKey === 'poster' ? '2px dashed #fb7299' : '2px solid transparent',
              borderRadius: dragOverKey === 'poster' ? 8 : 0,
              padding: editing ? 4 : 0,
              transition: 'border 0.15s, border-radius 0.15s',
            }}
            onDragOver={editing ? handleDragOver('poster', 'right') : undefined}
            onDrop={editing ? handleDrop('poster', 'right') : undefined}
          >
            {editing && (
              <div draggable onDragStart={handleDragStart('poster', 'right')} onDragEnd={handleDragEnd}
                style={{ cursor: 'grab', color: 'var(--text-muted)', fontSize: 14, textAlign: 'center', padding: '1px 0', userSelect: 'none', lineHeight: 1 }}>
                ⠿
              </div>
            )}
            <div style={{
              position: 'relative', width: `${layoutCfg.posterWidth}%`, aspectRatio: layoutCfg.posterAspectRatio,
              borderRadius: 8, overflow: 'hidden',
              border: '1px solid #30363d', background: 'linear-gradient(135deg, #1a1030, #2d1a2c)',
              cursor: dragging ? 'grabbing' : allImages.length > 0 ? 'grab' : 'default',
              opacity: posterHidden ? 0 : 1,
            }}
            onMouseDown={handlePosterMouseDown}
            onMouseMove={handlePosterMouseMove}
            onMouseUp={handlePosterMouseUp}
            onMouseLeave={handlePosterMouseUp}
          >
            {allImages.length > 0 ? (
              <img src={applyCutout(slideImage, cutoutNames)} alt={anime.title}
                draggable={false}
                data-modal-poster="true"
                onError={(e) => {
                  // 与网格同样的兜底：本地图缺失时退回原图，别让详情面板空着
                  const img = e.currentTarget;
                  if (img.dataset.fallback === '1') return;
                  const fb = fallbackPosterUrl(img.getAttribute('src') || '');
                  if (fb) { img.dataset.fallback = '1'; img.src = fb; }
                }}
                style={{
                  width: '100%', height: '100%', objectFit: 'cover',
                  objectPosition: `${posX}% ${posY}%`,
                  pointerEvents: 'none',
                }} />
            ) : (
              <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <span style={{ fontSize: '4rem', color: 'var(--brand-primary)', opacity: 0.4 }}>🎬</span>
              </div>
            )}
            {/* 焦点十字准星（拖拽时显示） */}
            {dragging && (
              <div style={{
                position:'absolute', left:`${posX}%`, top:`${posY}%`,
                width:16, height:16, transform:'translate(-50%,-50%)',
                border:'2px solid #fb7299', borderRadius:'50%',
                pointerEvents:'none', zIndex:5,
              }} />
            )}
            {/* 轮播箭头 */}
            {allImages.length > 1 && (<>
              <div onClick={(e)=>{e.stopPropagation();prevSlide();}} style={{ position:'absolute',left:4,top:'50%',transform:'translateY(-50%)',width:26,height:26,borderRadius:'50%',background:'rgba(0,0,0,0.6)',display:'flex',alignItems:'center',justifyContent:'center',cursor:'pointer',color:'#fff',fontSize:13,zIndex:3 }}><LeftOutlined /></div>
              <div onClick={(e)=>{e.stopPropagation();nextSlide();}} style={{ position:'absolute',right:4,top:'50%',transform:'translateY(-50%)',width:26,height:26,borderRadius:'50%',background:'rgba(0,0,0,0.6)',display:'flex',alignItems:'center',justifyContent:'center',cursor:'pointer',color:'#fff',fontSize:13,zIndex:3 }}><RightOutlined /></div>
              <div style={{ position:'absolute',bottom:6,left:'50%',transform:'translateX(-50%)',display:'flex',gap:4,zIndex:3 }}>
                {allImages.map((_,i)=><div key={i} style={{ width:6,height:6,borderRadius:'50%',background:i===slideIdx?'var(--brand-primary)':'rgba(255,255,255,0.4)' }} />)}
              </div>
            </>)}
            {slideImage===posterUrl && allImages.length>0 && (
              <div style={{ position:'absolute',top:6,left:6,background:'rgba(251,114,153,0.85)',borderRadius:4,padding:'1px 6px',fontSize:10,color:'#fff',fontWeight:600 }}>封面</div>
            )}
          </div>
          </div>

          {/* 按钮 */}
          <div style={{ display:'flex',gap:6, flexWrap:'wrap' }}>
            <Button size="small" icon={<PictureOutlined />} onClick={()=>setImageManagerOpen(true)}>图片管理</Button>
            {/* 拉片分析：切镜 + 分镜宫格，是 AI 影评的数据来源 */}
            <Button size="small" onClick={() => setWatchPanelOpen(true)}>📽️ 拉片分析</Button>
            {/* AI 影评：入口放在这里是因为它和海报/图片管理同属"这部番的素材"，
                而不是评分区（评分区是用户自己的判断，影评是 AI 的判断） */}
            {onOpenAiReview && (
              <Button size="small" onClick={() => anime && onOpenAiReview(anime)}>🎬 AI 影评</Button>
            )}
            {/* 保存外部封面到本地 */}
            {allImages.length > 0 && slideImage?.startsWith('http') && (
              <Button size="small" loading={savingPoster} onClick={handleSavePoster}>💾 保存封面</Button>
            )}
            {allImages.length > 0 && slideImage && (
              <>
                <Button size="small" onClick={() => setPreviewVisible(true)}>🔍 原图</Button>
                <Image src={slideImage} style={{ display: 'none' }}
                  preview={{ visible: previewVisible, onVisibleChange: (v) => setPreviewVisible(v) }} />
              </>
            )}
          </div>

          {/* 海报布局控件（仅编辑模式） */}
          {editing && (
            <div style={{ padding: '6px 8px', background: 'var(--bg-tertiary)', borderRadius: 6, border: '1px solid #30363d' }}>
              <div style={{ fontSize: 10, color: 'var(--text-muted)', marginBottom: 4 }}>🖼️ 海报宽度</div>
              <Slider
                min={30} max={100} step={5}
                value={layoutCfg.posterWidth}
                onChange={(v) => setLayoutCfg((prev) => ({ ...prev, posterWidth: v }))}
                tooltip={{ formatter: (v) => `${v}%` }}
                style={{ margin: '0 0 6px' }}
              />
              <div style={{ fontSize: 10, color: 'var(--text-muted)', marginBottom: 2 }}>宽高比</div>
              <Segmented
                size="small"
                value={layoutCfg.posterAspectRatio}
                onChange={(v) => setLayoutCfg((prev) => ({ ...prev, posterAspectRatio: v as DetailLayoutConfig['posterAspectRatio'] }))}
                options={[
                  { value: '3/4', label: '3:4' },
                  { value: '2/3', label: '2:3' },
                  { value: '1/2', label: '1:2' },
                  { value: '16/9', label: '16:9' },
                  { value: '1/1', label: '1:1' },
                ]}
                block
                style={{ background: 'var(--bg-primary)' }}
              />
            </div>
          )}

          {/* 角色（按模板配置显示）
              查看模式：有角色名才显示（空段落没意义）
              编辑模式：始终显示，否则「一个角色名都没有」时根本没有录入入口
                        —— 以前只能去 Excel 手填 */}
          {templateCfg.showCharacters && (characters.length > 0 || editing || relatedCards.length > 0) && (
            <div
              data-section-key="characters"
              style={{
                order: getSectionOrder('characters', 'right'),
                border: dragOverKey === 'characters' ? '2px dashed #fb7299' : '2px solid transparent',
                borderRadius: dragOverKey === 'characters' ? 8 : 0,
                padding: editing ? 4 : 0,
                transition: 'border 0.15s, border-radius 0.15s',
              }}
              onDragOver={editing ? handleDragOver('characters', 'right') : undefined}
              onDrop={editing ? handleDrop('characters', 'right') : undefined}
            >
              {editing && (
                <div draggable onDragStart={handleDragStart('characters', 'right')} onDragEnd={handleDragEnd}
                  style={{ cursor: 'grab', color: 'var(--text-muted)', fontSize: 14, textAlign: 'center', padding: '1px 0', userSelect: 'none', lineHeight: 1 }}>
                  ⠿
                </div>
              )}
              <Space wrap size={[2,2]}>
                {characters.map((c, i) => {
                  const card = characterCards.get(c);
                  const tag = (
                    <Tag
                      key={i}
                      color={card ? 'magenta' : 'purple'}
                      onClick={editing ? undefined : () => handleCharacterClick(c)}
                      closable={editing}
                      onClose={editing ? ((e) => { e.preventDefault(); removeCharacter(i); }) : undefined}
                      style={{ fontSize: 10, cursor: editing ? 'default' : 'pointer', borderStyle: card ? 'solid' : 'dashed' }}
                    >
                      {c}
                    </Tag>
                  );
                  // 已建卡：悬停显示该角色卡的加权总评
                  if (!card) return tag;
                  const ov = calcCardOverall(card);
                  return (
                    <Tooltip key={i} title={`角色卡总评 ${ov > 0 ? fmt2(ov) : '未评分'}`}>
                      {tag}
                    </Tooltip>
                  );
                })}
              </Space>
              {/* 关联角色卡：由角色卡的「所属作品」反查。
                  与上面手填的角色名槽互补 —— 后者靠人填且上限 4 个，
                  这里只要角色卡写了这部作品就会出现。 */}
              {!isCharacterCard && relatedCards.length > 0 && (
                <div style={{ marginTop: 6 }}>
                  <Space wrap size={[4, 4]}>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      关联角色卡 {relatedCards.length}
                    </span>
                    {relatedCards.map((card) => (
                      <Tooltip key={card.id} title={`打开角色卡《${card.title}》`}>
                        <Tag
                          color="magenta"
                          style={{ fontSize: 10, margin: 0, cursor: 'pointer' }}
                          onClick={() => onNavigate?.(card)}
                        >
                          {card.title}
                        </Tag>
                      </Tooltip>
                    ))}
                  </Space>
                </div>
              )}
              {editing && characters.length < MAX_CHARACTER_SLOTS && (
                <Space.Compact size="small" style={{ marginTop: 4 }}>
                  <Input
                    size="small"
                    placeholder="+角色名"
                    value={charInput}
                    onChange={(e) => setCharInput(e.target.value)}
                    onPressEnter={addCharacter}
                    style={{ width: 90 }}
                  />
                  <Button size="small" icon={<PlusOutlined />} onClick={addCharacter} />
                </Space.Compact>
              )}
              {editing && characters.length >= MAX_CHARACTER_SLOTS && (
                <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 4 }}>
                  已满 {MAX_CHARACTER_SLOTS} 个（Excel 只有 4 列角色名）
                </div>
              )}
            </div>
          )}

          {/* 标签编辑 */}
          <div
            data-section-key="tags"
            style={{
              order: getSectionOrder('tags', 'right'),
              border: dragOverKey === 'tags' ? '2px dashed #fb7299' : '2px solid transparent',
              borderRadius: dragOverKey === 'tags' ? 8 : 0,
              padding: editing ? 4 : 0,
              transition: 'border 0.15s, border-radius 0.15s',
            }}
            onDragOver={editing ? handleDragOver('tags', 'right') : undefined}
            onDrop={editing ? handleDrop('tags', 'right') : undefined}
          >
            {editing && (
              <div draggable onDragStart={handleDragStart('tags', 'right')} onDragEnd={handleDragEnd}
                style={{ cursor: 'grab', color: 'var(--text-muted)', fontSize: 14, textAlign: 'center', padding: '1px 0', userSelect: 'none', lineHeight: 1 }}>
                ⠿
              </div>
            )}
            <div>
            <Space wrap size={[4,4]}>
              {tags.map((t,i)=>(<Tag key={i} color={t.highlighted?'var(--brand-primary)':undefined} onClick={()=>toggleTag(i)} closable={editing} onClose={e=>{e.preventDefault();removeTag(i)}} style={{cursor:'pointer',fontSize:11}}>{t.name}</Tag>))}
            </Space>
            {editing && (
            <Space.Compact size="small" style={{marginTop:4}}>
              <Input size="small" placeholder="+标签" value={tagInput}
                onChange={e=>setTagInput(e.target.value)}
                onPressEnter={addTag}
                onFocus={() => setShowTagPicker(false)}
                style={{width:60}} />
              <Popover
                open={showTagPicker}
                onOpenChange={(v) => setShowTagPicker(v)}
                trigger="click"
                placement="bottomLeft"
                content={
                  <div style={{ maxWidth: 260, maxHeight: 240, overflowY: 'auto' }}>
                    {availableTags.length === 0 ? (
                      <span style={{ color: 'var(--text-secondary)', fontSize: 12 }}>暂无可用标签</span>
                    ) : (
                      <div
                      style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {availableTags.map(([name, count]) => (
                          <Tag key={name}
                            style={{ cursor: 'pointer', fontSize: 11 }}
                            onClick={() => selectTagFromPicker(name)}
                          >
                            {name}
                            <span style={{ fontSize: 10, opacity: 0.5, marginLeft: 2 }}>{count}</span>
                          </Tag>
                        ))}
                      </div>
                    )}
                  </div>
                }
              >
                <Button size="small" icon={<PlusOutlined />} onClick={addTag} />
              </Popover>
            </Space.Compact>
            )}
            {/* 智能打Tag（编辑模式） */}
            {editing && (
              <div style={{ marginTop: 6 }}>
                <Button
                  size="small"
                  icon={<TagOutlined />}
                  onClick={handleAutoTag}
                  loading={autoTagLoading}
                  style={{
                    background: 'var(--bg-quaternary)', borderColor: 'var(--border-primary)',
                    color: 'var(--text-secondary)', fontSize: 11,
                  }}
                >
                  🤖 智能打Tag
                </Button>
                {autoTagResult && autoTagResult.suggestedTags.length > 0 && (
                  <div style={{ marginTop: 6 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {autoTagResult.suggestedTags.map((t) => (
                        <Tag
                          key={t.name}
                          color="blue"
                          style={{ cursor: 'pointer', fontSize: 11 }}
                          onClick={() => adoptTag(t.name)}
                          title={t.reason}
                        >
                          + {t.name}
                        </Tag>
                      ))}
                    </div>
                    {/* 三档权限：read 下不给批量入口；confirm 要过确认；write 直接执行 */}
                    {aiPermission !== 'read' && (
                      <div style={{ marginTop: 6 }}>
                        {aiPermission === 'write' ? (
                          <Button size="small" onClick={adoptAllTags} style={{ fontSize: 11 }}>
                            全部采纳（{autoTagResult.suggestedTags.length}）
                          </Button>
                        ) : (
                          <Popconfirm
                            title="采纳全部建议标签？"
                            description={
                              <div style={{ maxWidth: 280, fontSize: 12 }}>
                                将新增：{proposalAdditions(tagProposal).join('、') || '（无）'}
                              </div>
                            }
                            okText="采纳"
                            cancelText="取消"
                            onConfirm={adoptAllTags}
                          >
                            <Button size="small" ghost type="primary" style={{ fontSize: 11 }}>
                              全部采纳（{autoTagResult.suggestedTags.length}）
                            </Button>
                          </Popconfirm>
                        )}
                      </div>
                    )}
                    {aiPermission === 'read' && (
                      <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 4 }}>
                        当前为只读模式：可逐条点击采纳，AI 不会批量改动你的数据。
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
          </div>
        </div>

      </div>

      {/* 图片管理弹窗 */}
      <ImageManager
        anime={anime}
        open={imageManagerOpen}
        imgHeight={imgHeight}
        onClose={()=>{
          setImageManagerOpen(false);
          loadImages(anime.title).then(stored => {
            const storedUrls = stored.map(img => img.dataUrl);
            setAllImages(posterUrl ? [posterUrl, ...storedUrls] : storedUrls);
          });
        }}
        onSetPoster={(url)=>{
          setPosterUrl(url);
          savePosterOverride(anime.id, url).catch(e => console.error(e));
          onPosterChange?.(anime.id, url);
          savePosterUrlToExcel({ ...anime, posterUrl: url }).catch(e => console.error(e));
          loadImages(anime.title).then(stored => {
            const storedUrls = stored.map(img => img.dataUrl);
            setAllImages([url, ...storedUrls.filter(u => u !== url)]);
            setSlideIdx(0);
          });
        }}
        onDeletePoster={(url)=>{
          if (posterUrl === url) {
            addToPosterBlacklist(anime.id);
            savePosterOverride(anime.id, '').catch(e => console.error(e));
            onPosterChange?.(anime.id, '');
            loadImages(anime.title).then(stored => {
              const storedUrls = stored.map(img => img.dataUrl);
              const remaining = storedUrls.filter(u => u !== url);
              setPosterUrl(remaining[0] || '');
              setAllImages(remaining);
              setSlideIdx(0);
            });
          }
        }}
      />

    </Modal>

    {/* 拉片分析面板：叠在详情之上，关掉后回到详情，不打断浏览上下文 */}
    {anime && (
      <WatchPanel
        open={watchPanelOpen}
        onClose={() => setWatchPanelOpen(false)}
        animeKey={animeKeyFor(anime)}
        title={anime.title}
        episodes={watchEpisodes}
        initialEpisode={anime.currentEpisode}
      />
    )}

    {/* 张数检测记录：挑一条挂到本番，采用后只填「张数」输入框 */}
    <FrameRecordPicker
      open={framePickerOpen}
      anime={anime}
      onClose={() => setFramePickerOpen(false)}
      onPicked={handleFrameRecordPicked}
      pickedHint={(record) => `已填入张数 ${fmtCels(record.celsPerSecond)}（${record.name}），点「保存到 Excel」写入`}
      hint="采用后：记录存进本机的「张数检测」档案，张数填进上面的输入框；点「保存到 Excel」才写进表格。"
    />
    </>
  );
};

export default AnimeDetailModal;
