import { useState, useEffect, useCallback, useRef } from 'react';
import { Popconfirm } from 'antd';
import { DeleteOutlined, CaretRightFilled } from '@ant-design/icons';
import type { AnimeEntry, Dimension } from '../types';
import { loadPosterPositions } from '../../features/anime-data/storage-service';
import { getTemplate, getPosterObjectPosition, getTemplateDimensions } from '../../features/anime-data/template-service';
import { calcEntryOverall } from '../../core/overall';
import { searchPoster } from '../../features/anime-data/excel-service';
import { formatReleaseDateCn } from '../../core/date';
import { formatScore } from '../../core/math';
import { useCutoutIndex } from '../../features/image-management/use-cutout-index';
import { applyCutout, fallbackPosterUrl } from '../../features/image-management/cutout-service';
import type { ScoreFocus } from '../../features/ranking/score-distribution';
import { findScoreRangeIndex } from '../../features/ranking/score-distribution';
import { animeKeyFor } from '../../core/music-links';
import { ensureMusicBindings, useMusicBindings } from '../../features/music/music-store';
import { useLocalBindingMap, episodesForKey } from '../features/local-library/local-store';

interface AnimeGridProps {
  animeList: AnimeEntry[];
  onAnimeClick: (anime: AnimeEntry) => void;
  activeDim?: string;
  onDeleteFromWatching?: (animeId: string) => void;
  batchMode?: boolean;
  selectedBatchAnime?: string[];
  onBatchAnimeChange?: (ids: string[]) => void;
  /** 当前激活模板的维度列表（用于维度标签查找） */
  templateDims?: Dimension[];
  /** 侧栏分布图点选的分数段：把网格滑到该分数段第一张卡 */
  scoreFocus?: ScoreFocus | null;
  /** 点卡片上的「音声」徽标 → 打开音乐候选框 */
  onOpenMusic?: (anime: AnimeEntry) => void;
  /** 点卡片上的播放键 → 打开本地选集播放器（只有绑定了本地目录的卡才有这个键） */
  onPlayLocal?: (anime: AnimeEntry) => void;
}

const AnimeGrid: React.FC<AnimeGridProps> = ({
  animeList, onAnimeClick, activeDim, onDeleteFromWatching,
  batchMode, selectedBatchAnime, onBatchAnimeChange,
  templateDims, scoreFocus, onOpenMusic, onPlayLocal,
}) => {
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  /** 已有去底立绘的目录集合；卡片据此决定用原图还是 cover-nobg.png */
  const cutoutNames = useCutoutIndex();
  /** 哪部番绑了几首歌（绑定变化很少，不会跟着播放进度重渲染） */
  const musicBindings = useMusicBindings();
  /**
   * 哪部番绑了本地番剧目录。
   * 只能在这里订阅、不能塞进每张卡的 map 里 —— hooks 不能在循环中调用。
   */
  const localBindings = useLocalBindingMap();

  useEffect(() => {
    void ensureMusicBindings();
  }, []);

  /**
   * 卡片海报自动补图（仅本次会话的内存，**不写库、不写 Excel**）
   *
   * 为什么卡片也补图：Excel 里没存海报的条目以前只能显示占位块，而详情面板却会实时搜给你看，
   * 于是出现「点开有图、卡片没图」。这里让卡片滚到视口时也搜一次，但结果只放在内存：
   * 搜错了不会污染数据（你可以在详情里删掉并拉黑），搜对了点「保存封面」才会真正持久化。
   */
  const [autoPosters, setAutoPosters] = useState<Record<string, string>>({});
  const gridRef = useRef<HTMLDivElement>(null);
  /** 已处理过的分布图点选序号，避免数据刷新时重复滚动 */
  const lastFocusNonceRef = useRef(0);
  const queueRef = useRef<{ id: string; alias: string; title: string }[]>([]);
  const runningRef = useRef(false);
  const queuedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setPositions(loadPosterPositions());
  }, [animeList]);

  /**
   * 侧栏分数分布图点选 → 把网格滑到该分数段。
   *
   * 用卡片上的 data-score 找第一张落在区间内的卡；一张都没有时（例如该分数段
   * 被分类/标签过滤掉了）退化为分数最接近的卡，避免点了完全没反应。
   */
  useEffect(() => {
    if (!scoreFocus || scoreFocus.dimKey !== activeDim) return;
    if (lastFocusNonceRef.current === scoreFocus.nonce) return;
    lastFocusNonceRef.current = scoreFocus.nonce;

    const root = gridRef.current;
    if (!root) return;
    const cards = Array.from(root.querySelectorAll<HTMLElement>('.anime-card[data-score]'));
    if (cards.length === 0) return;

    const scoreOf = (el: HTMLElement) => Number(el.dataset.score ?? 0);
    // 与侧栏排名列表共用同一套落点判定：区间内第一条，空档取最接近的一条
    const idx = findScoreRangeIndex(cards.map(scoreOf), scoreFocus.lo, scoreFocus.hi);
    if (idx < 0) return;
    const target = cards[idx];

    const scroller = root.closest('.main-content');
    if (!(scroller instanceof HTMLElement)) return;
    // 顶部只留 8px：顶栏包在高度受限的容器里，sticky 实际只在自身高度内生效
    // （滚过就跟着内容走了），所以不必为它让位
    const delta = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      + scroller.scrollTop - 8;
    scroller.scrollTo({ top: Math.max(0, delta), behavior: 'smooth' });
  }, [scoreFocus, activeDim, animeList]);

  /** 串行消费搜索队列：避免一次滚动就并发几十个请求把 AniList 打挂 */
  const drainQueue = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    while (queueRef.current.length > 0) {
      const job = queueRef.current.shift()!;
      try {
        const r = await searchPoster(job.alias, job.title);
        if (r.posterUrl) {
          setAutoPosters((prev) => (prev[job.id] ? prev : { ...prev, [job.id]: r.posterUrl }));
        }
      } catch {
        /* 单条失败无所谓，保持占位块 */
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    runningRef.current = false;
  }, []);

  /** 卡片进入视口时排队搜索一次 */
  useEffect(() => {
    const root = gridRef.current;
    if (!root || typeof IntersectionObserver === 'undefined') return undefined;
    const targets = Array.from(root.querySelectorAll<HTMLElement>('[data-need-poster="1"]'));
    if (targets.length === 0) return undefined;

    const io = new IntersectionObserver(
      (entries) => {
        let added = false;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          io.unobserve(el);
          const id = el.dataset.animeId || '';
          if (!id || queuedRef.current.has(id)) continue;
          queuedRef.current.add(id);
          queueRef.current.push({ id, alias: el.dataset.alias || '', title: el.dataset.title || '' });
          added = true;
        }
        if (added) void drainQueue();
      },
      { rootMargin: '300px' },
    );
    targets.forEach((t) => io.observe(t));
    return () => io.disconnect();
  }, [animeList, drainQueue]);

  /** 批量模式下切换番剧选中 */
  const toggleAnimeSelect = useCallback((id: string) => {
    if (!onBatchAnimeChange) return;
    const sel = selectedBatchAnime || [];
    onBatchAnimeChange(sel.includes(id) ? sel.filter((i) => i !== id) : [...sel, id]);
  }, [selectedBatchAnime, onBatchAnimeChange]);

  /**
   * 卡片跟随鼠标的高光：把指针坐标写成卡片上的 --mx / --my，
   * 由 CSS 画一个很淡的 radial-gradient。直接在 DOM 上写变量，
   * 不触发 React 重渲染，滑动网格时也不会掉帧。
   */
  const handlePointerMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('.anime-card');
    if (!card) return;
    const rect = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${e.clientX - rect.left}px`);
    card.style.setProperty('--my', `${e.clientY - rect.top}px`);
  }, []);

  if (animeList.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-orbit" aria-hidden>
          <span className="empty-orbit-ring" />
          <span className="empty-icon">🎬</span>
        </div>
        <div className="empty-text">这里还没有番剧</div>
        <div className="empty-hint">用顶栏的「新增」搜索一部，或按 ⌘K / Ctrl K 开始检索</div>
      </div>
    );
  }

  return (
    <div className="anime-grid" ref={gridRef} onMouseMove={handlePointerMove}>
      {animeList.map((anime, index) => {
        // 当前维度分数（dimValue 挂到 data-score 上，供分布图点击后定位该分数段）
        let dimScore: string | null = null;
        let dimValue: number | null = null;
        if (activeDim === 'overall') {
          const ov = calcEntryOverall(anime, getTemplateDimensions);
          if (ov > 0) { dimScore = `总评 ${formatScore(ov)}`; dimValue = ov; }
        } else if (activeDim === 'bgm' && anime.bangumiScore) {
          dimScore = `BGM ${formatScore(anime.bangumiScore)}`;
          dimValue = anime.bangumiScore;
        } else if (activeDim === 'frameCount' && anime.frameCount) {
          // 张数（张/秒）不是评分，单位不一样，标出来免得被当成 10 分制
          dimScore = `张数 ${formatScore(anime.frameCount)}`;
          dimValue = anime.frameCount;
        } else if (activeDim) {
          const s = anime.scores.find((sc) => sc.dimensionKey === activeDim);
          const label = (templateDims || []).find((d) => d.key === activeDim)?.label || activeDim;
          if (s && s.score > 0) { dimScore = `${label} ${formatScore(s.score)}`; dimValue = s.score; }
        }

        /**
         * 卡片右下角实际显示：维度分 → 总评 → BGM。
         *
         * 按观看时间 / 番名排序时 activeDim 不是分数维度，只显示 BGM 会让人误以为
         * 那是总评；这条没有该维度分时同理，退回总评更有参考价值。
         *
         * 注意别回填 dimValue：data-score 必须始终是 activeDim 的分数，
         * 否则分布图点选后会把这条误判进别的分数段。
         */
        let cardScore: string | null = dimScore;
        if (!cardScore) {
          const overall = calcEntryOverall(anime, getTemplateDimensions);
          cardScore = overall > 0
            ? `总评 ${formatScore(overall)}`
            : anime.bangumiScore ? `BGM ${formatScore(anime.bangumiScore)}` : null;
        }

        /** 观看时间（Excel 里是 YYYY-MM-DD）；没记录就留空，不占位 */
        const watchLabel = anime.watchDate || '';

        const isSelected = batchMode && selectedBatchAnime?.includes(anime.id);
        const autoUrl = autoPosters[anime.id];
        /**
         * 已保存的海报优先用去底版（若该角色已有 cover-nobg.png）。
         * 只对已持久化的 posterUrl 生效 —— 自动搜到的临时图没有对应目录。
         */
        const savedPoster = anime.posterUrl ? applyCutout(anime.posterUrl, cutoutNames) : '';
        const posterUrl = savedPoster || autoUrl || '';
        /** 是否来自"自动搜索"（用于角标提示，且用于触发懒加载） */
        const isAuto = !anime.posterUrl && !!autoUrl;
        const needPoster = !anime.posterUrl;
        /**
         * 海报裁剪位置：条目级拖拽位置优先，否则用所属模板的默认焦点。
         * 角色立绘是全身竖图（实测宽高比 0.35，脸在最上方），而卡片容器是 3/4=0.75，
         * object-fit:cover + 居中会裁掉顶部约 26% —— 脸正好被裁掉。
         * 角色模板把焦点设成 '50% 0%' 后，卡片上能看到头和上半身。
         */
        const posterObjPos = getPosterObjectPosition(anime.templateId, positions[anime.id]);
        /** 容器比例也跟随模板（番剧模板是 3/4，与 CSS 默认一致；角色模板是 1/2） */
        const posterAspect = getTemplate(anime.templateId).layoutConfig?.posterAspectRatio;

        /** 这部番绑了几首歌（角标） */
        const boundCount = (musicBindings.map[animeKeyFor(anime)] ?? []).length;
        /**
         * 这部番绑定的本地集数。
         * 没绑本地目录 → 数组为空 → 不渲染播放键（用户没绑就不该看见这个按钮）。
         */
        const localEpisodes = localBindings[animeKeyFor(anime)] ? episodesForKey(animeKeyFor(anime)) : [];
        /**
         * 只有「音声」维度下、且这条真的有音声分时，徽标才可点。
         * 否则徽标显示的是退回的总评/BGM，点开音乐候选框会像点错了东西。
         */
        const audioCta = activeDim === 'audio' && !!dimScore && !!onOpenMusic;

        return (
          <div
            key={anime.id}
            className={`anime-card${isSelected ? ' is-selected' : ''}`}
            data-score={dimValue ?? undefined}
            style={{ '--i': Math.min(index, 22) } as React.CSSProperties}
            onClick={() => batchMode ? toggleAnimeSelect(anime.id) : onAnimeClick(anime)}
          >
            {/* 海报区 */}
            <div className="poster-wrap" style={posterAspect ? { aspectRatio: posterAspect } : undefined}>
              {/* 跟随指针的柔光（纯装饰，无交互） */}
              <span className="card-spotlight" aria-hidden />

              {/* 批量选择复选框 */}
              {batchMode && (
                <div className={`card-check${isSelected ? ' is-on' : ''}`}>
                  {isSelected ? '✓' : ''}
                </div>
              )}
              {posterUrl ? (
                <img src={posterUrl} alt={anime.title} loading="lazy"
                  data-poster-anime-id={anime.id}
                  style={posterObjPos ? { objectPosition: posterObjPos } : undefined}
                  onError={(e) => {
                    const img = e.currentTarget;
                    // 兜底：本地图缺失时先退回同目录的原图，而不是直接只剩占位符。
                    // 海报 URL 可能指向已失效的派生文件（例如被改名的去底图）。
                    const fallback = img.dataset.fallback !== '1' ? fallbackPosterUrl(img.getAttribute('src') || '') : null;
                    if (fallback) {
                      img.dataset.fallback = '1';
                      img.src = fallback;
                      return;
                    }
                    img.style.display = 'none';
                    img.parentElement!.querySelector('.poster-placeholder')?.classList.remove('hidden');
                  }}
                />
              ) : null}
              {/* 无海报（或尚未搜到）时占位；同时挂上懒加载标记 */}
              <div
                className={`poster-placeholder${posterUrl ? ' hidden' : ''}`}
                data-need-poster={needPoster ? '1' : undefined}
                data-anime-id={needPoster ? anime.id : undefined}
                data-title={needPoster ? anime.title : undefined}
                data-alias={needPoster ? (anime.searchAlias || '') : undefined}
              >
                🎬
              </div>
              {/* 自动搜到的图给个小角标，避免误以为是自己保存的 */}
              {isAuto && <div className="poster-auto-badge">自动</div>}

              {/* 绑定过本地文件：顶栏播放键，点开选集播放 */}
              {onPlayLocal && localEpisodes.length > 0 && (
                <div
                  className="card-play-btn"
                  title={`本地播放 · 共 ${localEpisodes.length} 集`}
                  aria-label="本地播放"
                  onClick={(e) => { e.stopPropagation(); onPlayLocal(anime); }}
                >
                  <CaretRightFilled />
                </div>
              )}

              {/* 已绑定音乐：海报左上角的小角标，点一下能直接听 */}
              {boundCount > 0 && onOpenMusic && (
                <div
                  className="poster-music-badge"
                  data-music-entry="card"
                  title={`已绑定 ${boundCount} 首音乐`}
                  onClick={(e) => { e.stopPropagation(); onOpenMusic(anime); }}
                >
                  ♪ {boundCount}
                </div>
              )}

              {/* 悬停时从海报底部滑出的标签 */}
              {anime.tags.length > 0 && (
                <div className="card-tags" aria-hidden>
                  {anime.tags.slice(0, 3).map((t) => (
                    <span key={t.name} className="card-tag">{t.name}</span>
                  ))}
                  {anime.tags.length > 3 && (
                    <span className="card-tag card-tag-more">+{anime.tags.length - 3}</span>
                  )}
                </div>
              )}

              {/* 在看删除按钮 */}
              {onDeleteFromWatching && (
                <Popconfirm
                  title="确定移除？" description="不会同步删除 Excel 中的数据"
                  onConfirm={(e) => { e?.stopPropagation(); onDeleteFromWatching(anime.id); }}
                  onCancel={(e) => e?.stopPropagation()}
                  okText="移除" cancelText="取消"
                >
                  <div className="card-delete-btn" onClick={(e) => e.stopPropagation()} title="从列表中移除">
                    <DeleteOutlined style={{ fontSize: 13 }} />
                  </div>
                </Popconfirm>
              )}
            </div>

            {/* 信息区 */}
            <div
              className={`card-info${posterUrl ? ' has-poster-bg' : ''}`}
              style={posterUrl ? { '--poster-url': `url(${posterUrl})` } as React.CSSProperties : undefined}
            >
              <div className="card-title" title={anime.title}>{anime.title}</div>
              <div className="card-meta">
                <span className="card-year">{anime.releaseDate ? formatReleaseDateCn(anime.releaseDate) : '未知'}</span>
                {watchLabel ? (
                  <span className="card-watch" title={`观看时间 ${watchLabel}`}>{watchLabel}</span>
                ) : null}
                {cardScore ? (
                  <span
                    className={`dim-score${audioCta ? ' dim-score-music' : ''}`}
                    title={audioCta ? '点一下挑歌 / 播放这部番的音乐' : cardScore}
                    onClick={audioCta ? (e) => { e.stopPropagation(); onOpenMusic!(anime); } : undefined}
                    style={audioCta ? { cursor: 'pointer' } : undefined}
                  >
                    <span className="dim-score-label">
                      {audioCta ? `♪ ${cardScore.split(' ')[0]}` : cardScore.split(' ')[0]}
                    </span>
                    <span className="dim-score-value">{cardScore.split(' ').slice(1).join(' ') || '—'}</span>
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default AnimeGrid;
