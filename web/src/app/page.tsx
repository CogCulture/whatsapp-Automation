'use client';

import React, { useState, useEffect, useRef } from 'react';

type Tab = 'dashboard' | 'inbox' | 'alerts' | 'audit' | 'automations' | 'search' | 'connect' | 'settings';
type ChatScope = 'groups' | 'direct' | 'all';

const CHAT_SCOPE_OPTIONS: ReadonlyArray<{ id: ChatScope; title: string; desc: string }> = [
  {
    id: 'groups',
    title: 'Group chats only',
    desc: 'Only sync and display WhatsApp group chats. One-on-one chats are skipped and hidden.'
  },
  {
    id: 'direct',
    title: 'One-on-one chats only',
    desc: 'Only sync and display direct 1-on-1 chats. Group chats are skipped and hidden.'
  },
  {
    id: 'all',
    title: 'All chats',
    desc: 'Sync and display both group chats and one-on-one chats.'
  }
];

interface WeeklyDay {
  day: string;
  count: number;
  heightPercent: number;
}

interface Stats {
  messagesSynced: number;
  activeRules: number;
  autoRepliesToday: number;
  deliveryRate: string;
  weeklyActivity?: WeeklyDay[];
}

interface Chat {
  jid: string;
  name: string;
  is_group?: boolean;
  display_jid?: string;
  unread_count: number;
  last_message: string;
  last_message_time: number;
  avatar_ver?: number;
}

interface SyncStatus {
  state: 'idle' | 'syncing' | 'completed';
  chatsCount: number;
  messagesCount: number;
  lastSyncedAt: number | null;
  message: string;
}

interface SyncLogItem {
  id: number;
  scope: string;
  chats_count: number;
  messages_count: number;
  message: string;
  created_at: number;
}

interface AuditLogItem {
  id: number;
  event_type: 'alert_created' | 'alert_replied' | 'manual_reply_sent' | 'auto_reply_sent' | string;
  chat_jid?: string | null;
  chat_name?: string | null;
  actor?: string | null;
  target_person?: string | null;
  message_id?: string | null;
  summary?: string | null;
  details?: string | null;
  created_at: number;
}

interface Message {
  id: string;
  chat_jid: string;
  sender: string;
  text: string;
  timestamp: number;
  from_me: number;
  status: string;
  participant?: string | null;
  media_type?: string | null;
  media_filename?: string | null;
  media_mimetype?: string | null;
  media_size?: number | null;
  media_path?: string | null;
  mentions?: string[];
  mention_targets?: Record<string, string>;
}

function formatFileSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileMeta(m: Message): {
  isMedia: boolean;
  type: 'document' | 'image' | 'video' | 'audio' | 'sticker' | 'other';
  fileName: string;
  extension: string;
  formatLabel: string;
  badgeColor: string;
  badgeLabel: string;
  formattedSize: string;
  captionText: string;
} {
  const text = (m.text || '').trim();
  const mediaType = (m.media_type || '').toLowerCase();
  const mediaFilename = (m.media_filename || '').trim();

  const isClip = text.startsWith('📎 ') || text === '📎 Attachment' || text === '📎 Media / Attachment';
  const rawClipName = text.startsWith('📎 ') ? text.replace('📎 ', '').trim() : '';

  let fileName = mediaFilename || rawClipName;

  let ext = '';
  if (fileName && fileName.includes('.')) {
    ext = fileName.split('.').pop()?.toLowerCase() || '';
  } else if (m.media_mimetype) {
    const rawMime = m.media_mimetype.toLowerCase();
    if (rawMime.includes('pdf')) ext = 'pdf';
    else if (rawMime.includes('jpeg') || rawMime.includes('jpg')) ext = 'jpg';
    else if (rawMime.includes('png')) ext = 'png';
    else if (rawMime.includes('webp')) ext = 'webp';
    else if (rawMime.includes('mp4')) ext = 'mp4';
    else if (rawMime.includes('ogg')) ext = 'ogg';
    else if (rawMime.includes('mpeg') || rawMime.includes('mp3')) ext = 'mp3';
    else if (rawMime.includes('word') || rawMime.includes('docx')) ext = 'docx';
    else if (rawMime.includes('sheet') || rawMime.includes('excel')) ext = 'xlsx';
    else if (rawMime.includes('powerpoint') || rawMime.includes('presentation')) ext = 'pptx';
    else if (rawMime.includes('zip')) ext = 'zip';
    else {
      ext = rawMime.split('/')[1]?.split(';')[0]?.toLowerCase() || '';
    }
  }

  // Derive format from mediaType if ext is still empty
  if (!ext) {
    if (mediaType === 'image') ext = 'jpg';
    else if (mediaType === 'video') ext = 'mp4';
    else if (mediaType === 'audio') ext = 'mp3';
    else if (mediaType === 'sticker') ext = 'webp';
    else if (mediaType === 'document') ext = 'pdf';
  }

  if (!fileName && (mediaType === 'document' || isClip || (!text && (m.media_type || m.media_size)))) {
    fileName = ext ? `Document.${ext}` : 'Document.pdf';
  } else if (!fileName && !text) {
    fileName = ext ? `Attachment.${ext}` : 'Attachment';
  }

  let type: 'document' | 'image' | 'video' | 'audio' | 'sticker' | 'other' = 'document';
  if (mediaType === 'image' || ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) {
    type = 'image';
  } else if (mediaType === 'video' || ['mp4', 'mov', 'avi', 'mkv'].includes(ext)) {
    type = 'video';
  } else if (mediaType === 'audio' || ['mp3', 'ogg', 'wav', 'm4a', 'aac'].includes(ext)) {
    type = 'audio';
  } else if (mediaType === 'sticker') {
    type = 'sticker';
  } else if (mediaType === 'document' || ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt', 'zip', 'rar', '7z'].includes(ext)) {
    type = 'document';
  } else if (isClip || (!text && (m.media_type || m.media_size))) {
    type = 'document';
  } else {
    type = 'document';
  }

  const isMedia = Boolean(mediaType || m.media_filename || m.media_size || isClip);

  let formatLabel = (ext || mediaType || 'FILE').toUpperCase();
  if (formatLabel === 'OTHER' || !formatLabel) {
    formatLabel = 'DOCUMENT';
  }

  let badgeColor = '#54656F';
  let badgeLabel = formatLabel.slice(0, 4);

  if (ext === 'pdf') {
    badgeColor = '#EA4335';
    badgeLabel = 'PDF';
  } else if (['doc', 'docx'].includes(ext)) {
    badgeColor = '#2B579A';
    badgeLabel = 'DOCX';
  } else if (['xls', 'xlsx', 'csv'].includes(ext)) {
    badgeColor = '#107C41';
    badgeLabel = 'XLSX';
  } else if (['ppt', 'pptx'].includes(ext)) {
    badgeColor = '#D24726';
    badgeLabel = 'PPT';
  } else if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) {
    badgeColor = '#7B1FA2';
    badgeLabel = 'ZIP';
  } else if (type === 'image') {
    badgeColor = '#00A884';
    badgeLabel = 'IMG';
  } else if (type === 'video') {
    badgeColor = '#0284C7';
    badgeLabel = 'VID';
  } else if (type === 'audio') {
    badgeColor = '#6366F1';
    badgeLabel = 'AUDIO';
  }

  const formattedSize = formatFileSize(m.media_size);

  let captionText = text;
  if (captionText === `📎 ${fileName}` || captionText === '📎 Attachment' || captionText === '📎 Media / Attachment' || captionText === fileName) {
    captionText = '';
  }

  return {
    isMedia,
    type,
    fileName: fileName || (ext ? `File.${ext}` : 'Document.pdf'),
    extension: ext,
    formatLabel,
    badgeColor,
    badgeLabel,
    formattedSize,
    captionText
  };
}

function MediaFileIcon({ meta }: { meta: ReturnType<typeof getFileMeta> }) {
  return (
    <svg width="38" height="42" viewBox="0 0 40 44" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path
        d="M9 2.5h14.5L31 10v27.5a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3v-32a3 3 0 0 1 3-3Z"
        fill="#FFFFFF"
        stroke={meta.badgeColor}
        strokeWidth="2"
      />
      <path d="M23.5 2.5V10H31" fill="#F1F5F9" stroke={meta.badgeColor} strokeWidth="2" strokeLinejoin="round" />
      <path d="M11 16h13M11 20h13" stroke="#CBD5E1" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="8" y="25" width="21" height="11" rx="2.5" fill={meta.badgeColor} />
      <text
        x="18.5"
        y="32.5"
        textAnchor="middle"
        fill="#FFFFFF"
        fontSize="5.5"
        fontWeight="800"
        fontFamily="Arial, sans-serif"
        letterSpacing=".2"
      >
        {meta.badgeLabel.slice(0, 5)}
      </text>
    </svg>
  );
}

function ImageMediaPreview({
  message,
  meta,
  apiBase,
  isDark = false
}: {
  message: Message;
  meta: ReturnType<typeof getFileMeta>;
  apiBase: string;
  isDark?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const filename = encodeURIComponent(meta.fileName);
  const mediaUrl = `${apiBase}/api/media/${encodeURIComponent(message.id)}?filename=${filename}`;
  const downloadUrl = `${mediaUrl}&download=1`;

  useEffect(() => {
    setFailed(false);
  }, [mediaUrl]);

  if (failed) {
    return <DocumentMediaCard message={message} meta={meta} apiBase={apiBase} isDark={isDark} />;
  }

  return (
    <div style={{ position: 'relative', width: 'fit-content', maxWidth: '100%', margin: '2px 0 4px' }}>
      <a
        href={mediaUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open ${meta.fileName}`}
        style={{ display: 'block', lineHeight: 0, borderRadius: '10px', overflow: 'hidden' }}
      >
        <img
          src={mediaUrl}
          alt={meta.fileName}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          style={{
            display: 'block',
            width: 'auto',
            height: 'auto',
            maxWidth: 'min(280px, 100%)',
            maxHeight: '320px',
            objectFit: 'contain',
            borderRadius: '10px'
          }}
        />
      </a>
      <a
        href={downloadUrl}
        download={meta.fileName}
        title={`Download ${meta.fileName}`}
        aria-label={`Download ${meta.fileName}`}
        style={{
          position: 'absolute',
          top: '8px',
          right: '8px',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '30px',
          height: '30px',
          borderRadius: '50%',
          color: '#334155',
          background: isDark ? '#E2E8F0' : '#FFFFFF',
          boxShadow: '0 1px 5px rgba(0,0,0,0.22)',
          textDecoration: 'none'
        }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <path d="m7 10 5 5 5-5" />
          <path d="M12 15V3" />
        </svg>
      </a>
    </div>
  );
}

function DocumentMediaCard({
  message,
  meta,
  apiBase,
  isDark = false
}: {
  message: Message;
  meta: ReturnType<typeof getFileMeta>;
  apiBase: string;
  isDark?: boolean;
}) {
  const isFromMe = Boolean(message.from_me);
  const downloadUrl = `${apiBase}/api/media/${encodeURIComponent(message.id)}?filename=${encodeURIComponent(meta.fileName)}&download=1`;

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '9px',
        padding: '7px 9px',
        backgroundColor: isDark
          ? (isFromMe ? 'rgba(0, 0, 0, 0.22)' : 'rgba(11, 20, 26, 0.55)')
          : (isFromMe ? 'rgba(255, 255, 255, 0.55)' : '#F0F2F5'),
        borderRadius: '9px',
        border: `1px solid ${isDark ? 'rgba(255, 255, 255, 0.08)' : (isFromMe ? 'rgba(0, 0, 0, 0.08)' : '#E2E8F0')}`,
        minWidth: '185px',
        maxWidth: '275px',
        margin: '2px 0 4px 0',
        boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
        transition: 'all 0.15s ease'
      }}
    >
      <MediaFileIcon meta={meta} />

      {/* File Information */}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: '12px',
            fontWeight: 600,
            color: isDark ? '#E9EDEF' : '#111B21',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis'
          }}
          title={meta.fileName}
        >
          {meta.fileName}
        </div>
        <div
          style={{
            fontSize: '10px',
            color: isDark ? '#8696A0' : '#667781',
            display: 'flex',
            alignItems: 'center',
            gap: '5px',
            marginTop: '2px'
          }}
        >
          {meta.formattedSize && <span>{meta.formattedSize}</span>}
          {meta.formattedSize && <span>·</span>}
          <span style={{ textTransform: 'uppercase', fontWeight: 600 }}>
            {meta.formatLabel}
          </span>
        </div>
      </div>

      {/* Download Action Button */}
      <a
        href={downloadUrl}
        target="_blank"
        rel="noopener noreferrer"
        download={meta.fileName}
        title={`Download ${meta.fileName}`}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '28px',
          height: '28px',
          borderRadius: '50%',
          border: `1px solid ${isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.1)'}`,
          backgroundColor: isDark ? '#2A3942' : '#FFFFFF',
          color: isDark ? '#E9EDEF' : '#54656F',
          cursor: 'pointer',
          flexShrink: 0,
          textDecoration: 'none',
          boxShadow: '0 1px 2px rgba(0,0,0,0.08)',
          transition: 'all 0.15s ease'
        }}
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      </a>
    </div>
  );
}

interface SelectOption {
  value: string;
  label: string;
  searchText?: string;
  optionContent?: React.ReactNode;
}

function CustomSelect({
  value,
  onChange,
  options,
  height = 34,
  marginTop,
  searchable = false,
  searchPlaceholder = 'Search...',
  searchMatchMode = 'includes',
  menuMaxHeight
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  height?: number;
  marginTop?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  searchMatchMode?: 'includes' | 'prefix';
  menuMaxHeight?: number;
}) {
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setSearchQuery('');
      return;
    }

    if (searchable) {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
    }

    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, searchable]);

  const handleToggle = () => {
    if (!open && containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const spaceAbove = rect.top;
      const targetHeight = Math.min(menuMaxHeight || 220, 320);
      setOpenUp(spaceBelow < targetHeight && spaceAbove > spaceBelow);
    }
    setOpen(prev => !prev);
  };

  const selectedOption = options.find(opt => opt.value === value);
  const normalizedSearch = searchQuery.trimStart().toLowerCase();
  const visibleOptions = searchable && normalizedSearch
    ? options.filter(opt => {
        if (!opt.value) return false;
        const hay = (opt.searchText || opt.label || '').trim().toLowerCase();
        return searchMatchMode === 'prefix'
          ? hay.startsWith(normalizedSearch)
          : hay.includes(normalizedSearch);
      })
    : options;

  return (
    <div
      ref={containerRef}
      className="custom-select"
      style={marginTop ? { marginTop } : undefined}
    >
      <button
        type="button"
        className={`in custom-select-trigger${open ? ' open' : ''}`}
        style={{ height: `${height}px` }}
        onClick={handleToggle}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="custom-select-value">{selectedOption?.label ?? value}</span>
        <span className="custom-select-chevron" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </span>
      </button>

      {open && (
        <div
          className={`custom-select-menu${openUp ? ' open-up' : ''}`}
          style={menuMaxHeight ? { maxHeight: `${menuMaxHeight}px` } : undefined}
          role="listbox"
        >
          {searchable && (
            <div
              style={{
                flexShrink: 0,
                background: '#FFFFFF',
                padding: '2px 2px 6px 2px',
                marginBottom: '2px',
                borderBottom: '1px solid #EDF2EF'
              }}
              onMouseDown={e => e.stopPropagation()}
            >
              <input
                ref={searchInputRef}
                type="text"
                className="in"
                style={{ width: '100%', height: '32px', fontSize: '12px', padding: '0 12px' }}
                placeholder={searchPlaceholder}
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                onKeyDown={e => e.stopPropagation()}
              />
            </div>
          )}
          <div className="custom-select-options">
            {visibleOptions.length === 0 ? (
              <div className="mut" style={{ padding: '12px', textAlign: 'center', fontSize: '12px' }}>
                No matches for &quot;{searchQuery}&quot;
              </div>
            ) : (
              visibleOptions.map(opt => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`custom-select-option${isSelected ? ' selected' : ''}`}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                  >
                    {opt.optionContent ?? (
                      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {opt.label}
                      </span>
                    )}
                    {isSelected && (
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

interface WatchedPerson {
  id: number;
  name: string;
  phone?: string | null;
  jid?: string | null;
  lid?: string | null;
  created_at?: number;
}

interface ContactSuggestion {
  name: string;
  phone: string;
  jid: string;
  lid: string;
  aliases?: string;
}

interface GroupAlert {
  id: number;
  alert_type: string;
  watched_person_id?: number | null;
  watched_person_name?: string | null;
  chat_jid: string;
  chat_name?: string | null;
  message_id: string;
  sender_jid?: string | null;
  sender_name?: string | null;
  message_text?: string | null;
  message_timestamp: number;
  status: 'pending' | 'replied';
  reply_type?: 'quoted' | 'mention' | 'untagged' | 'manual' | null;
  reply_msg_id?: string | null;
  reply_sender?: string | null;
  reply_text?: string | null;
  replied_at?: number | null;
  llm_verified?: number;
}

interface Rule {
  id: number;
  name: string;
  keyword: string;
  condition: string;
  action: string;
  template: string;
  delay_sec: number;
  enabled: number;
  mention?: string;
}

interface TriggerLog {
  id: number;
  rule_name: string;
  chat_jid: string;
  contact_name: string;
  matched_keyword: string;
  action_taken: string;
  created_at: number;
}

interface RuleSummaryItem {
  rule: Rule;
  total_matches: number;
  total_chats: number;
}

interface RuleMatchMessage {
  id: string;
  chat_jid: string;
  sender: string;
  text: string;
  timestamp: number;
  from_me: number;
  chat_name: string;
  avatar_ver?: number;
}

const API_BASE = 'http://localhost:3001';

function Avatar({
  jid,
  initials,
  isGroup,
  version,
  forceLoad = false,
  size = 36
}: {
  jid?: string;
  initials: string;
  isGroup?: boolean;
  version?: number;
  forceLoad?: boolean;
  size?: number;
}) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [jid]);

  const src = jid ? `${API_BASE}/api/avatar/${encodeURIComponent(jid)}?v=${version || 0}` : null;
  // avatar_ver is only set once a DP was cached, so skip the request (and its 404 noise) otherwise
  const showImage = Boolean(src) && !failed && (forceLoad || (version || 0) > 0);

  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        flexShrink: 0,
        position: 'relative',
        overflow: 'hidden',
        background: isGroup ? '#E0F2FE' : '#E9F5EF',
        border: isGroup ? '1.5px solid #BAE6FD' : '1px solid #D1E7DD',
        color: isGroup ? '#0284C7' : '#06241D',
        fontWeight: 700,
        fontSize: Math.max(11, Math.round(size * 0.36)),
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}
      title={isGroup ? 'Group Chat' : undefined}
    >
      <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {isGroup ? (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
          </svg>
        ) : (
          initials
        )}
      </div>
      {showImage && (
        <img
          src={src!}
          alt=""
          loading="lazy"
          onError={() => setFailed(true)}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            display: 'block'
          }}
        />
      )}
    </div>
  );
}

function formatPhoneNumber(num?: string | null): string {
  if (!num) return '+91 88639 43053';
  if (/[a-zA-Z]/.test(num)) return num;
  const digits = num.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
  }
  if (num.startsWith('+')) {
    return num;
  }
  return `+${digits}`;
}

export default function Home() {
  // Default landing page is 'connect' until an account is linked
  const [tab, setTab] = useState<Tab>('connect');
  const [connectionStatus, setConnectionStatus] = useState<{
    state: string;
    user?: string | null;
    phone?: string | null;
    qrDataUrl?: string | null;
    owner?: { name: string; phone: string; lid?: string };
  }>({ state: 'connecting' });

  const [ownerInfo, setOwnerInfo] = useState<{
    name: string;
    phone: string;
    lid?: string;
  }>({
    name: 'Naveen Kumar',
    phone: '+91 88639 43053',
    lid: '24193718611969'
  });

  const [stats, setStats] = useState<Stats>({
    messagesSynced: 0,
    activeRules: 0,
    autoRepliesToday: 0,
    deliveryRate: '100%',
    weeklyActivity: [
      { day: 'Mon', count: 0, heightPercent: 4 },
      { day: 'Tue', count: 0, heightPercent: 4 },
      { day: 'Wed', count: 0, heightPercent: 4 },
      { day: 'Thu', count: 0, heightPercent: 4 },
      { day: 'Fri', count: 0, heightPercent: 4 },
      { day: 'Sat', count: 0, heightPercent: 4 },
      { day: 'Sun', count: 0, heightPercent: 4 },
    ]
  });

  const [chats, setChats] = useState<Chat[]>([]);
  const [selectedChatJid, setSelectedChatJid] = useState<string>('');
  const selectedChatJidRef = useRef<string>('');
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    selectedChatJidRef.current = selectedChatJid;
  }, [selectedChatJid]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [chatSearch, setChatSearch] = useState('');
  const [replyText, setReplyText] = useState('');
  const [qrLoading, setQrLoading] = useState(false);
  const minSpinnerUntilRef = useRef<number>(0);
  const pendingQrTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [connectMode, setConnectMode] = useState<'qr' | 'code'>('qr');
  const [pairPhone, setPairPhone] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [pairLoading, setPairLoading] = useState(false);
  const [pairError, setPairError] = useState('');
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [chatScope, setChatScope] = useState<ChatScope>('all');
  const [pendingScope, setPendingScope] = useState<ChatScope>('groups');
  const [chatScopeConfigured, setChatScopeConfigured] = useState<boolean>(true);
  const [showScopePrompt, setShowScopePrompt] = useState<boolean>(false);
  const [isApplyingScope, setIsApplyingScope] = useState<boolean>(false);
  const [chatTheme, setChatTheme] = useState<'light' | 'dark'>('light');
  const [chatFilter, setChatFilter] = useState<'all' | 'direct' | 'group'>('all');
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState<boolean>(false);
  const [isChatLoading, setIsChatLoading] = useState<boolean>(false);
  const [filterMatchIdx, setFilterMatchIdx] = useState<number>(0); // 0-based index for in-chat filter nav
  const matchedMsgRefsMap = React.useRef<Map<string, HTMLDivElement | null>>(new Map());
  const pendingTargetScrollRef = useRef<string | null>(null);
  const [targetHighlightMsgId, setTargetHighlightMsgId] = useState<string | null>(null);
  const [ruleSummaries, setRuleSummaries] = useState<RuleSummaryItem[]>([]);
  const [selectedRuleForDrilldown, setSelectedRuleForDrilldown] = useState<Rule | null>(null);
  const selectedRuleForDrilldownRef = useRef<Rule | null>(null);
  useEffect(() => {
    selectedRuleForDrilldownRef.current = selectedRuleForDrilldown;
  }, [selectedRuleForDrilldown]);
  const [drilldownMatches, setDrilldownMatches] = useState<RuleMatchMessage[]>([]);
  const [isDrilldownLoading, setIsDrilldownLoading] = useState<boolean>(false);
  const [directChatPreview, setDirectChatPreview] = useState<Chat | null>(null);
  const chatMessagesCacheRef = useRef<Map<string, Message[]>>(new Map());
  const chatScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>({
    state: 'completed',
    chatsCount: 0,
    messagesCount: 0,
    lastSyncedAt: Date.now(),
    message: 'Sync complete'
  });
  const [syncHistory, setSyncHistory] = useState<SyncLogItem[]>([]);

  const [rules, setRules] = useState<Rule[]>([]);
  const [triggerLogs, setTriggerLogs] = useState<TriggerLog[]>([]);
  const [watchedPeople, setWatchedPeople] = useState<WatchedPerson[]>([]);
  const [contactSuggestions, setContactSuggestions] = useState<ContactSuggestion[]>([]);
  const [watchName, setWatchName] = useState('');
  const [watchPhone, setWatchPhone] = useState('');
  const [selectedContactOption, setSelectedContactOption] = useState('');
  const [showWatchFields, setShowWatchFields] = useState(false);
  const [alerts, setAlerts] = useState<GroupAlert[]>([]);
  const [alertCounts, setAlertCounts] = useState<{
    total: number;
    pending: number;
    replied: number;
    unansweredPending?: number;
    watchedPending?: number;
  }>({ total: 0, pending: 0, replied: 0, unansweredPending: 0, watchedPending: 0 });
  const [alertFilter, setAlertFilter] = useState<'all' | 'pending' | 'unanswered_2h' | 'watched_person' | 'replied'>('all');
  const [isScanningAlerts, setIsScanningAlerts] = useState(false);
  const [alertReplyTargetId, setAlertReplyTargetId] = useState<number | null>(null);
  const [alertReplyText, setAlertReplyText] = useState('');
  const [isSendingAlertReply, setIsSendingAlertReply] = useState(false);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [auditCounts, setAuditCounts] = useState<{
    total: number;
    manualReplies: number;
    alertsCreated: number;
    alertsReplied: number;
  }>({ total: 0, manualReplies: 0, alertsCreated: 0, alertsReplied: 0 });
  const [auditTypeFilter, setAuditTypeFilter] = useState<'all' | 'manual_reply_sent' | 'alert_created' | 'alert_replied'>('all');
  const [auditChatFilter, setAuditChatFilter] = useState<string>('');

  // Rule builder form
  const [ruleName, setRuleName] = useState('');
  const [ruleKeyword, setRuleKeyword] = useState('');
  const [ruleMention, setRuleMention] = useState<string>('none');
  const [ruleCondition, setRuleCondition] = useState('All chats');
  const [ruleAction, setRuleAction] = useState('Filter & Highlight');
  const [ruleTemplate, setRuleTemplate] = useState('Hello {name}, thanks for contacting us!');
  const [ruleDelay, setRuleDelay] = useState(0);

  // Edit Rule Modal State
  const [editingRule, setEditingRule] = useState<Rule | null>(null);
  const [editName, setEditName] = useState('');
  const [editWords, setEditWords] = useState<string[]>([]);
  const [newWordInput, setNewWordInput] = useState('');
  const [editMention, setEditMention] = useState<string>('none');
  const [editCondition, setEditCondition] = useState('All chats');
  const [editAction, setEditAction] = useState('Filter & Highlight');
  const [editTemplate, setEditTemplate] = useState('');
  const [editDelay, setEditDelay] = useState(0);
  const [editEnabled, setEditEnabled] = useState(1);
  const [isSavingRule, setIsSavingRule] = useState(false);

  const openEditRuleModal = (rule: Rule) => {
    setEditingRule(rule);
    setEditName(rule.name);
    const words = rule.keyword
      ? rule.keyword.split(',').map(w => w.trim()).filter(Boolean)
      : [];
    setEditWords(words);
    setNewWordInput('');
    setEditMention(rule.mention || 'none');
    setEditCondition(rule.condition || 'All chats');
    setEditAction(rule.action || 'Filter & Highlight');
    setEditTemplate(rule.template || 'Hello {name}, thanks for contacting us!');
    setEditDelay(rule.delay_sec || 0);
    setEditEnabled(rule.enabled ?? 1);
  };

  const openRuleDrilldown = (rule: Rule) => {
    setSelectedRuleForDrilldown(rule);
    setFilterRuleId(rule.id);
    setIsDrilldownLoading(true);

    const activeJid = selectedChatJidRef.current;
    const localMatches = activeJid
      ? messages.filter(m => checkMessageMatchesRule(m.text, rule, activeJid.endsWith('@g.us'), ownerInfo).matched)
      : [];
    if (localMatches.length > 0) {
      const latestLocal = localMatches[localMatches.length - 1];
      setFilterMatchIdx(localMatches.length - 1);
      setTargetHighlightMsgId(latestLocal.id);
      pendingTargetScrollRef.current = null;
      requestAnimationFrame(() => {
        matchedMsgRefsMap.current.get(latestLocal.id)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    } else {
      setTargetHighlightMsgId(null);
      setFilterMatchIdx(0);
    }

    fetch(`${API_BASE}/api/rules/${rule.id}/matches`)
      .then(r => r.json())
      .then(data => {
        const list = Array.isArray(data) ? [...data] : [];
        list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        setDrilldownMatches(list);
        if (selectedRuleForDrilldownRef.current?.id === rule.id && activeJid && selectedChatJidRef.current === activeJid) {
          const matchInChat = list.find(m => m.chat_jid === activeJid);
          if (matchInChat && localMatches.length === 0) {
            handleSelectChat(activeJid, matchInChat.id);
          }
        }
      })
      .catch(console.error)
      .finally(() => setIsDrilldownLoading(false));
  };

  const handleSelectRuleMatch = (match: RuleMatchMessage, rule: Rule) => {
    setFilterRuleId(rule.id);
    setTargetHighlightMsgId(match.id);
    handleSelectChat(match.chat_jid, match.id);
  };

  const handleAddEditWord = () => {
    const trimmed = newWordInput.trim().replace(/^,+|,+$/g, '');
    if (!trimmed) return;
    const parts = trimmed.split(',').map(p => p.trim()).filter(Boolean);
    const newWords = [...editWords];
    for (const p of parts) {
      if (!newWords.some(w => w.toLowerCase() === p.toLowerCase())) {
        newWords.push(p);
      }
    }
    setEditWords(newWords);
    setNewWordInput('');
  };

  const handleDeleteEditWord = (index: number) => {
    setEditWords(prev => prev.filter((_, i) => i !== index));
  };

  const handleSaveEditRule = async () => {
    if (!editingRule) return;
    if (!editName.trim()) {
      alert('Please provide a rule name');
      return;
    }
    if (editWords.length === 0 && editMention === 'none') {
      alert('Please add at least one filter word or select an @mention filter');
      return;
    }

    setIsSavingRule(true);
    const keywordStr = editWords.join(', ');

    try {
      const res = await fetch(`${API_BASE}/api/rules/${editingRule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: editName.trim(),
          keyword: keywordStr,
          mention: editMention,
          condition: editCondition,
          action: editAction,
          template: editTemplate,
          delay_sec: Number(editDelay) || 0,
          enabled: editEnabled
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.rules) {
        setRules(data.rules);
      } else {
        const updated = await fetch(`${API_BASE}/api/rules`).then(r => r.json());
        setRules(updated);
      }
      setEditingRule(null);
    } catch (err) {
      console.error('Failed to update rule:', err);
      alert('Failed to update rule');
    } finally {
      setIsSavingRule(false);
    }
  };

  const handleDeleteRuleFromModal = async () => {
    if (!editingRule) return;
    await handleDeleteRule(editingRule.id, editingRule.name);
    setEditingRule(null);
  };

  // Active filter by rule in inbox
  const [filterRuleId, setFilterRuleId] = useState<number | null>(null);

  // Search view state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFilter, setSearchFilter] = useState<'all' | 'last30' | 'incoming'>('all');
  const [searchType, setSearchType] = useState<'all' | 'text' | 'document' | 'image' | 'video' | 'audio' | 'sticker'>('all');
  const [searchChatJid, setSearchChatJid] = useState('');
  const [searchSender, setSearchSender] = useState('');
  const [searchDateFrom, setSearchDateFrom] = useState('');
  const [searchDateTo, setSearchDateTo] = useState('');
  const [searchResults, setSearchResults] = useState<any[]>([]);

  // 1. Restore cached state from localStorage for instant, zero-latency rendering
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const savedTab = localStorage.getItem('wautomate_tab') as Tab;
      if (savedTab && ['connect', 'dashboard', 'inbox', 'alerts', 'audit', 'automations', 'search', 'settings'].includes(savedTab)) {
        setTab(savedTab);
      }
      const savedChat = localStorage.getItem('wautomate_selected_chat');
      if (savedChat) setSelectedChatJid(savedChat);

      const savedFilter = localStorage.getItem('wautomate_chat_filter') as 'all' | 'direct' | 'group';
      if (savedFilter && ['all', 'direct', 'group'].includes(savedFilter)) {
        setChatFilter(savedFilter);
      }

      const savedTheme = localStorage.getItem('wautomate_chat_theme');
      if (savedTheme === 'dark' || savedTheme === 'light') {
        setChatTheme(savedTheme);
      }

      const cachedChats = localStorage.getItem('wautomate_cached_chats');
      if (cachedChats) {
        const parsed = JSON.parse(cachedChats);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setChats(parsed);
        }
      }

      const cachedRules = localStorage.getItem('wautomate_cached_rules');
      if (cachedRules) {
        const parsed = JSON.parse(cachedRules);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setRules(parsed);
        }
      }

      const cachedStats = localStorage.getItem('wautomate_cached_stats');
      if (cachedStats) {
        const parsed = JSON.parse(cachedStats);
        if (parsed && typeof parsed === 'object') {
          setStats(parsed);
        }
      }

      const cachedOwner = localStorage.getItem('wautomate_cached_owner');
      if (cachedOwner) {
        const parsed = JSON.parse(cachedOwner);
        if (parsed?.name) setOwnerInfo(parsed);
      }
    } catch (e) {
      console.error('Error loading cached state from localStorage:', e);
    }
  }, []);

  // 2. Persist state changes to localStorage
  useEffect(() => {
    if (typeof window !== 'undefined' && tab) {
      localStorage.setItem('wautomate_tab', tab);
    }
  }, [tab]);

  useEffect(() => {
    if (typeof window !== 'undefined' && selectedChatJid) {
      localStorage.setItem('wautomate_selected_chat', selectedChatJid);
    }
  }, [selectedChatJid]);

  useEffect(() => {
    if (typeof window !== 'undefined' && chatFilter) {
      localStorage.setItem('wautomate_chat_filter', chatFilter);
    }
  }, [chatFilter]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('wautomate_chat_theme', chatTheme);
    }
  }, [chatTheme]);

  useEffect(() => {
    if (typeof window !== 'undefined' && chats.length > 0) {
      try {
        localStorage.setItem('wautomate_cached_chats', JSON.stringify(chats));
      } catch (e) {}
    }
  }, [chats]);

  useEffect(() => {
    if (typeof window !== 'undefined' && rules.length > 0) {
      try {
        localStorage.setItem('wautomate_cached_rules', JSON.stringify(rules));
      } catch (e) {}
    }
  }, [rules]);

  useEffect(() => {
    if (typeof window !== 'undefined' && stats) {
      try {
        localStorage.setItem('wautomate_cached_stats', JSON.stringify(stats));
      } catch (e) {}
    }
  }, [stats]);

  useEffect(() => {
    if (typeof window !== 'undefined' && ownerInfo) {
      try {
        localStorage.setItem('wautomate_cached_owner', JSON.stringify(ownerInfo));
      } catch (e) {}
    }
  }, [ownerInfo]);

  const fetchRuleSummaries = React.useCallback(() => {
    fetch(`${API_BASE}/api/rules/summary`)
      .then(r => r.json())
      .then(data => {
        if (Array.isArray(data)) setRuleSummaries(data);
      })
      .catch(console.error);
  }, []);

  const fetchAlertsAndWatched = React.useCallback(async () => {
    try {
      const [watchedRes, alertsRes] = await Promise.all([
        fetch(`${API_BASE}/api/watched-people`).then(r => r.json()).catch(() => ({ people: [], contacts: [] })),
        fetch(`${API_BASE}/api/alerts`).then(r => r.json()).catch(() => ({ alerts: [], counts: { total: 0, pending: 0, replied: 0 } }))
      ]);
      if (Array.isArray(watchedRes?.people)) setWatchedPeople(watchedRes.people);
      if (Array.isArray(watchedRes?.contacts)) setContactSuggestions(watchedRes.contacts);
      if (Array.isArray(alertsRes?.alerts)) setAlerts(alertsRes.alerts);
      if (alertsRes?.counts) setAlertCounts(alertsRes.counts);
    } catch (e) {
      console.error('Fetch alerts/watched error:', e);
    }
  }, []);

  const fetchAuditLogs = React.useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (auditTypeFilter !== 'all') params.set('type', auditTypeFilter);
      if (auditChatFilter) params.set('chatJid', auditChatFilter);
      const data = await fetch(`${API_BASE}/api/audit-logs?${params.toString()}`).then(r => r.json()).catch(() => null);
      if (data && Array.isArray(data.logs)) setAuditLogs(data.logs);
      if (data?.counts) setAuditCounts(data.counts);
    } catch (e) {
      console.error('Fetch audit logs error:', e);
    }
  }, [auditTypeFilter, auditChatFilter]);

  useEffect(() => {
    if (tab === 'audit') {
      fetchAuditLogs();
    }
  }, [tab, fetchAuditLogs]);

  // Fetch initial real data
  const fetchData = async () => {
    try {
      const [statusRes, statsRes, chatsRes, rulesRes, triggersRes, summaryRes, syncHistoryRes] = await Promise.all([
        fetch(`${API_BASE}/api/status`).then(r => r.json()).catch(() => ({ state: 'connecting' })),
        fetch(`${API_BASE}/api/stats`).then(r => r.json()).catch(() => ({ messagesSynced: 0, activeRules: 0, autoRepliesToday: 0, deliveryRate: '100%' })),
        fetch(`${API_BASE}/api/chats`).then(r => r.json()).catch(() => []),
        fetch(`${API_BASE}/api/rules`).then(r => r.json()).catch(() => []),
        fetch(`${API_BASE}/api/triggers`).then(r => r.json()).catch(() => []),
        fetch(`${API_BASE}/api/rules/summary`).then(r => r.json()).catch(() => []),
        fetch(`${API_BASE}/api/sync-history`).then(r => r.json()).catch(() => []),
      ]);
      if (Array.isArray(syncHistoryRes)) setSyncHistory(syncHistoryRes);
      fetchAlertsAndWatched();
      fetchAuditLogs();

      setConnectionStatus(statusRes);
      if (statusRes.owner) {
        setOwnerInfo({
          name: statusRes.owner.name || statusRes.user || 'Naveen Kumar',
          phone: statusRes.owner.phone || statusRes.phone || '+91 88639 43053',
          lid: statusRes.owner.lid || '24193718611969'
        });
      } else if (statusRes.user) {
        setOwnerInfo(prev => ({ ...prev, name: statusRes.user }));
      }
      if (statusRes.syncStatus) {
        setSyncStatus(statusRes.syncStatus);
      }
      if (statusRes.chatScope && ['groups', 'direct', 'all'].includes(statusRes.chatScope)) {
        const s = statusRes.chatScope as ChatScope;
        setChatScope(s);
        setPendingScope(prev => (statusRes.chatScopeConfigured ? s : prev));
        if (s === 'groups') setChatFilter('group');
        else if (s === 'direct') setChatFilter('direct');
      }
      if (typeof statusRes.chatScopeConfigured === 'boolean') {
        setChatScopeConfigured(statusRes.chatScopeConfigured);
        if (statusRes.state === 'connected' && !statusRes.chatScopeConfigured) {
          setShowScopePrompt(true);
        }
      }
      // If already connected on load, switch to dashboard or retain cached tab
      if (statusRes.state === 'connected') {
        setTab(prev => prev === 'connect' ? 'dashboard' : prev);
      }

      setStats(statsRes);
      setChats(chatsRes);
      if (Array.isArray(chatsRes) && chatsRes.length > 0) {
        setSelectedChatJid(prev => {
          if (prev && chatsRes.some((c: any) => c.jid === prev)) return prev;
          const savedChat = typeof window !== 'undefined' ? localStorage.getItem('wautomate_selected_chat') : null;
          if (savedChat && chatsRes.some((c: any) => c.jid === savedChat)) return savedChat;
          const firstActive = chatsRes.find((c: any) => (c.msg_count > 0 || (c.last_message && c.last_message.trim())) && !c.jid.includes('status@broadcast')) || chatsRes[0];
          return firstActive ? firstActive.jid : '';
        });
      } else if (Array.isArray(chatsRes)) {
        setSelectedChatJid('');
        setMessages([]);
      }
      setRules(rulesRes);
      if (Array.isArray(summaryRes)) setRuleSummaries(summaryRes);
      setTriggerLogs(triggersRes);
    } catch (e) {
      console.error('Fetch error:', e);
    }
  };

  useEffect(() => {
    // Automatic reload on Next.js chunk version mismatch after rebuild
    const handleChunkError = (e: ErrorEvent) => {
      const msg = e.message || '';
      if (msg.includes('Loading chunk') || msg.includes('ChunkLoadError') || msg.includes('Minified React error #423')) {
        window.location.reload();
      }
    };
    const handleRejection = (e: PromiseRejectionEvent) => {
      const reason = e.reason;
      const msg = reason?.message || String(reason || '');
      if (reason?.name === 'ChunkLoadError' || msg.includes('ChunkLoadError') || msg.includes('Loading chunk')) {
        window.location.reload();
      }
    };
    window.addEventListener('error', handleChunkError);
    window.addEventListener('unhandledrejection', handleRejection);

    fetchData();

    // SSE connection for real-time live events
    const eventSource = new EventSource(`${API_BASE}/api/events`);
    let isFallbackPollRunning = false;
    const fallbackPollTimer = window.setInterval(() => {
      if (
        eventSource.readyState === EventSource.OPEN ||
        document.visibilityState !== 'visible' ||
        isFallbackPollRunning
      ) {
        return;
      }

      const chatJid = selectedChatJidRef.current;
      if (!chatJid) return;

      isFallbackPollRunning = true;
      Promise.all([
        fetch(`${API_BASE}/api/chats`).then(r => r.json()),
        fetch(`${API_BASE}/api/messages?chatJid=${encodeURIComponent(chatJid)}`).then(r => r.json())
      ])
        .then(([chatsRes, msgs]) => {
          if (Array.isArray(chatsRes)) setChats(chatsRes);
          if (!Array.isArray(msgs) || selectedChatJidRef.current !== chatJid) return;

          chatMessagesCacheRef.current.set(chatJid, msgs);
          setMessages(msgs);
          const container = chatScrollContainerRef.current;
          if (container) {
            const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 180;
            if (isNearBottom) {
              setTimeout(() => {
                container.scrollTop = container.scrollHeight;
              }, 30);
            }
          }
        })
        .catch(console.error)
        .finally(() => {
          isFallbackPollRunning = false;
        });
    }, 15000);

    eventSource.addEventListener('status', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.owner) {
          setOwnerInfo({
            name: data.owner.name || data.user || 'Naveen Kumar',
            phone: data.owner.phone || data.phone || '+91 88639 43053',
            lid: data.owner.lid || '24193718611969'
          });
        } else if (data.user) {
          setOwnerInfo(prev => ({ ...prev, name: data.user }));
        }
        setConnectionStatus(prev => {
          if (data.state === 'connected' && prev.state !== 'connected') {
            setTab('dashboard'); // Auto-navigate to dashboard once successfully connected
          }
          return { ...prev, ...data };
        });
        if (data.chatScope && ['groups', 'direct', 'all'].includes(data.chatScope)) {
          const s = data.chatScope as ChatScope;
          setChatScope(s);
          if (data.chatScopeConfigured) setPendingScope(s);
          if (s === 'groups') setChatFilter('group');
          else if (s === 'direct') setChatFilter('direct');
        }
        if (typeof data.chatScopeConfigured === 'boolean') {
          setChatScopeConfigured(data.chatScopeConfigured);
          if (data.state === 'connected' && !data.chatScopeConfigured) {
            setShowScopePrompt(true);
          }
        }
      } catch (err) {}
    });

    eventSource.addEventListener('chat_scope', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.scope && ['groups', 'direct', 'all'].includes(data.scope)) {
          const s = data.scope as ChatScope;
          setChatScope(s);
          setPendingScope(s);
          setChatScopeConfigured(true);
          setShowScopePrompt(false);
          if (s === 'groups') setChatFilter('group');
          else if (s === 'direct') setChatFilter('direct');
          else setChatFilter('all');
        }
      } catch (err) {}
    });

    eventSource.addEventListener('qr', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (pendingQrTimerRef.current) {
          clearTimeout(pendingQrTimerRef.current);
          pendingQrTimerRef.current = null;
        }

        const remaining = Math.max(0, minSpinnerUntilRef.current - Date.now());
        if (remaining > 0) {
          pendingQrTimerRef.current = setTimeout(() => {
            setConnectionStatus(prev => ({ ...prev, qrDataUrl: data.qrDataUrl, state: 'qr_ready' }));
            setQrLoading(false);
          }, remaining);
        } else {
          setConnectionStatus(prev => ({ ...prev, qrDataUrl: data.qrDataUrl, state: 'qr_ready' }));
          setQrLoading(false);
        }
      } catch (err) {}
    });

    eventSource.addEventListener('sync_status', (e) => {
      try {
        const data = JSON.parse(e.data);
        setSyncStatus(data);
        if (data?.state === 'completed') {
          fetch(`${API_BASE}/api/sync-history`).then(r => r.json()).then(list => {
            if (Array.isArray(list)) setSyncHistory(list);
          }).catch(() => {});
        }
      } catch (err) {}
    });

    eventSource.addEventListener('message', () => {
      fetchData();
      if (selectedRuleForDrilldownRef.current) {
        const activeRuleId = selectedRuleForDrilldownRef.current.id;
        fetch(`${API_BASE}/api/rules/${activeRuleId}/matches`)
          .then(r => r.json())
          .then(data => {
            if (selectedRuleForDrilldownRef.current?.id === activeRuleId && Array.isArray(data)) {
              const sorted = [...data].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
              setDrilldownMatches(sorted);
            }
          })
          .catch(() => {});
      }
      if (selectedChatJidRef.current) {
        fetch(`${API_BASE}/api/messages?chatJid=${encodeURIComponent(selectedChatJidRef.current)}`)
          .then(r => r.json())
          .then(msgs => {
            const msgList = Array.isArray(msgs) ? msgs : [];
            setMessages(msgList);
            const container = chatScrollContainerRef.current;
            if (container) {
              const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 180;
              if (isNearBottom) {
                setTimeout(() => {
                  container.scrollTop = container.scrollHeight;
                }, 30);
              }
            }
          })
          .catch(console.error);
      }
    });

    eventSource.addEventListener('trigger', (e) => {
      try {
        const data = JSON.parse(e.data);
        setTriggerLogs(prev => [data, ...prev]);
        setStats(prev => ({ ...prev, autoRepliesToday: prev.autoRepliesToday + 1 }));
      } catch (err) {}
    });

    eventSource.addEventListener('rules_updated', (e) => {
      try {
        setRules(JSON.parse(e.data));
        fetchRuleSummaries();
      } catch (err) {}
    });

    eventSource.addEventListener('alert', () => {
      fetchAlertsAndWatched();
      fetchAuditLogs();
    });

    eventSource.addEventListener('alert_updated', () => {
      fetchAlertsAndWatched();
      fetchAuditLogs();
    });

    eventSource.addEventListener('watched_updated', () => {
      fetchAlertsAndWatched();
    });

    eventSource.addEventListener('audit_updated', () => {
      fetchAuditLogs();
    });

    return () => {
      window.removeEventListener('error', handleChunkError);
      window.removeEventListener('unhandledrejection', handleRejection);
      eventSource.close();
      window.clearInterval(fallbackPollTimer);
      if (pendingQrTimerRef.current) {
        clearTimeout(pendingQrTimerRef.current);
      }
    };
  }, []);

  const handleSelectChat = (chatJid: string, targetMsgId?: string) => {
    if (!chatJid) return;
    if (targetMsgId) {
      pendingTargetScrollRef.current = targetMsgId;
      setTargetHighlightMsgId(targetMsgId);
    } else {
      pendingTargetScrollRef.current = null;
      setFilterRuleId(selectedRuleForDrilldownRef.current ? selectedRuleForDrilldownRef.current.id : null);
      setFilterMatchIdx(0);
      setFilterIsolateOnly(false);
      setTargetHighlightMsgId(null);
    }
    setReplyText('');

    // If chat is already selected, don't re-clear or show spinner (unless targetMsgId isn't loaded yet)
    if (selectedChatJid === chatJid && messages.length > 0 && (!targetMsgId || messages.some(m => m.id === targetMsgId))) {
      if (targetMsgId) {
        pendingTargetScrollRef.current = null;
        requestAnimationFrame(() => {
          matchedMsgRefsMap.current.get(targetMsgId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      }
      return;
    }

    setSelectedChatJid(chatJid);
    selectedChatJidRef.current = chatJid;
    matchedMsgRefsMap.current.clear();

    // Optimistically mark chat as read in local state
    setChats(prev => prev.map(c => c.jid === chatJid ? { ...c, unread_count: 0 } : c));

    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem('wautomate_selected_chat', chatJid);
      } catch (e) {}
    }

    const fetchLimit = targetMsgId ? 2000 : 100;

    // CHECK CLIENT CACHE FIRST (Instant 0ms switch):
    const cached = chatMessagesCacheRef.current.get(chatJid);
    if (cached && cached.length > 0 && (!targetMsgId || cached.some(m => m.id === targetMsgId))) {
      setMessages(cached);
      setIsChatLoading(false);
      if (!targetMsgId) {
        setTimeout(() => {
          if (chatScrollContainerRef.current && selectedChatJidRef.current === chatJid && !pendingTargetScrollRef.current) {
            chatScrollContainerRef.current.scrollTop = chatScrollContainerRef.current.scrollHeight;
          }
        }, 20);
      }

      // Silently revalidate in background without blocking UI:
      fetch(`${API_BASE}/api/messages?chatJid=${encodeURIComponent(chatJid)}&limit=${fetchLimit}`)
        .then(r => r.json())
        .then(msgs => {
          if (Array.isArray(msgs) && msgs.length > 0 && selectedChatJidRef.current === chatJid) {
            chatMessagesCacheRef.current.set(chatJid, msgs);
            setMessages(msgs);
          }
        })
        .catch(() => {});
      return;
    }

    // If not in cache (or jumping to an older target message): show spinner and fetch
    setMessages([]);
    setIsChatLoading(true);

    fetch(`${API_BASE}/api/messages?chatJid=${encodeURIComponent(chatJid)}&limit=${fetchLimit}`)
      .then(r => r.json())
      .then(msgs => {
        const msgList = Array.isArray(msgs) ? msgs : [];
        if (selectedChatJidRef.current === chatJid) {
          chatMessagesCacheRef.current.set(chatJid, msgList);
          setMessages(msgList);
          setIsChatLoading(false);
          if (!targetMsgId) {
            setTimeout(() => {
              if (chatScrollContainerRef.current && selectedChatJidRef.current === chatJid && !pendingTargetScrollRef.current) {
                chatScrollContainerRef.current.scrollTop = chatScrollContainerRef.current.scrollHeight;
              }
            }, 30);
          }
        }
      })
      .catch(e => {
        console.error(e);
        if (selectedChatJidRef.current === chatJid) {
          setIsChatLoading(false);
        }
      });
  };

  const handleOpenDirectFromMention = async (targetJid: string | undefined, mentionName: string) => {
    const cleanName = mentionName.trim();
    const localMatch =
      (targetJid ? chats.find(c => c.jid === targetJid) : undefined) ||
      directChats.find(c => (c.name || '').trim().toLowerCase() === cleanName.toLowerCase());

    let resolvedChat: Chat | null = localMatch || null;
    try {
      const res = await fetch(`${API_BASE}/api/chats/open-direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jid: targetJid || localMatch?.jid || '', name: cleanName })
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.chat?.jid) {
          resolvedChat = data.chat as Chat;
        }
      }
    } catch (e) {
      console.error('Failed to open direct chat from mention:', e);
    }

    if (!resolvedChat && targetJid) {
      resolvedChat = {
        jid: targetJid,
        name: cleanName || targetJid,
        is_group: false,
        last_message: '',
        last_message_time: 0,
        unread_count: 0
      };
    }

    if (!resolvedChat?.jid) return;

    setDirectChatPreview(resolvedChat);
    if (chatScope !== 'groups') {
      setChats(prev => (prev.some(c => c.jid === resolvedChat!.jid) ? prev : [resolvedChat!, ...prev]));
      if (chatScope === 'all' && chatFilter === 'group') {
        setChatFilter('all');
      }
      setChatSearch('');
    }
    setTab('inbox');
    handleSelectChat(resolvedChat.jid);
  };

  // Only trigger on initial load or if selectedChatJid is set externally
  useEffect(() => {
    if (selectedChatJid && messages.length === 0 && !isChatLoading) {
      handleSelectChat(selectedChatJid);
    }
  }, [selectedChatJid]);

  // Execute search when query or filter changes
  useEffect(() => {
    if (tab === 'search') {
      const hasCriteria = Boolean(
        searchQuery.trim() ||
        searchType !== 'all' ||
        searchChatJid ||
        searchSender.trim() ||
        searchDateFrom ||
        searchDateTo ||
        searchFilter !== 'all'
      );
      if (hasCriteria) {
        const params = new URLSearchParams();
        if (searchQuery.trim()) params.set('q', searchQuery.trim());
        if (searchFilter !== 'all') params.set('filter', searchFilter);
        if (searchType !== 'all') params.set('type', searchType);
        if (searchChatJid) params.set('chatJid', searchChatJid);
        if (searchSender.trim()) params.set('sender', searchSender.trim());
        if (searchDateFrom) params.set('dateFrom', searchDateFrom);
        if (searchDateTo) params.set('dateTo', searchDateTo);
        fetch(`${API_BASE}/api/search?${params.toString()}`)
          .then(r => r.json())
          .then(data => setSearchResults(Array.isArray(data) ? data : []))
          .catch(console.error);
      } else {
        setSearchResults([]);
      }
    }
  }, [tab, searchQuery, searchFilter, searchType, searchChatJid, searchSender, searchDateFrom, searchDateTo]);

  const handleSendMessage = async () => {
    if (!replyText.trim() || !selectedChatJid) return;
    const textToSend = replyText;
    setReplyText('');

    try {
      await fetch(`${API_BASE}/api/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatJid: selectedChatJid, text: textToSend }),
      });
      const msgs = await fetch(`${API_BASE}/api/messages?chatJid=${encodeURIComponent(selectedChatJid)}`).then(r => r.json());
      const msgList = Array.isArray(msgs) ? msgs : [];
      setMessages(msgList);
      setTimeout(() => {
        if (chatScrollContainerRef.current) {
          chatScrollContainerRef.current.scrollTop = chatScrollContainerRef.current.scrollHeight;
        }
      }, 30);
    } catch (e) {
      console.error('Send error:', e);
    }
  };

  const handleToggleRule = async (ruleId: number, currentEnabled: number) => {
    const next = currentEnabled === 1 ? 0 : 1;
    setRules(prev => prev.map(r => r.id === ruleId ? { ...r, enabled: next } : r));
    await fetch(`${API_BASE}/api/rules/${ruleId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: next }),
    });
  };

  const handleDeleteRule = async (ruleId: number, _ruleName: string) => {
    setRules(prev => prev.filter(r => r.id !== ruleId));
    if (selectedRuleForDrilldown?.id === ruleId) {
      setSelectedRuleForDrilldown(null);
      setDrilldownMatches([]);
    }
    if (filterRuleId === ruleId) {
      setFilterRuleId(null);
      setTargetHighlightMsgId(null);
    }
    try {
      await fetch(`${API_BASE}/api/rules/${ruleId}`, {
        method: 'DELETE',
      });
      const updated = await fetch(`${API_BASE}/api/rules`).then(r => r.json());
      if (Array.isArray(updated)) setRules(updated);
      fetchRuleSummaries();
    } catch (e) {
      console.error('Delete rule error:', e);
    }
  };

  const handleRenameContact = async (chat: Chat) => {
    const currentName = chat.name || '';
    const newName = window.prompt(`Set custom name for ${chat.display_jid || chat.jid}:`, currentName.startsWith('+') ? '' : currentName);
    if (!newName || !newName.trim() || newName.trim() === currentName) return;

    try {
      await fetch(`${API_BASE}/api/contacts/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jid: chat.jid, name: newName.trim() })
      });
      setChats(prev => prev.map(c => c.jid === chat.jid ? { ...c, name: newName.trim() } : c));
      await fetchData();
    } catch (e) {
      console.error('Rename error:', e);
    }
  };

  const handleSaveRule = async () => {
    if (!ruleName.trim()) {
      alert('Please provide a rule name');
      return;
    }
    if (!ruleKeyword.trim() && ruleMention === 'none') {
      alert('Please provide keywords or select a mention filter');
      return;
    }
    try {
      const res = await fetch(`${API_BASE}/api/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: ruleName.trim(),
          keyword: ruleKeyword.trim(),
          condition: ruleCondition,
          action: ruleAction,
          template: ruleTemplate,
          delay_sec: Number(ruleDelay) || 0,
          enabled: 1,
          mention: ruleMention
        }),
      });
      const data = await res.json().catch(() => ({}));
      setRuleName('');
      setRuleKeyword('');
      setRuleMention('none');
      if (data.rules) {
        setRules(data.rules);
      } else {
        const updated = await fetch(`${API_BASE}/api/rules`).then(r => r.json());
        setRules(updated);
      }
    } catch (e) {
      console.error('Error saving rule:', e);
    }
  };

  const handleReconnect = async () => {
    if (pendingQrTimerRef.current) {
      clearTimeout(pendingQrTimerRef.current);
      pendingQrTimerRef.current = null;
    }
    // Instantly wipe older QR code so it disappears right away
    minSpinnerUntilRef.current = Date.now() + 500;
    setQrLoading(true);
    setConnectionStatus(prev => ({ ...prev, qrDataUrl: null, state: 'qr_ready' }));

    try {
      await fetch(`${API_BASE}/api/reconnect`, { method: 'POST' });
    } catch (e) {
      console.error('Reconnect error:', e);
      const remaining = Math.max(0, minSpinnerUntilRef.current - Date.now());
      pendingQrTimerRef.current = setTimeout(() => {
        setQrLoading(false);
      }, remaining);
    }
  };

  const handleRequestPairCode = async () => {
    if (!pairPhone.trim()) {
      setPairError('Please enter your phone number with country code (e.g. +1234567890)');
      return;
    }
    setPairLoading(true);
    setPairError('');
    setPairCode('');
    try {
      const res = await fetch(`${API_BASE}/api/pair-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: pairPhone })
      });
      const data = await res.json();
      if (data.pairingCode) {
        setPairCode(data.pairingCode);
      } else {
        setPairError(data.error || 'Failed to request code. Make sure socket is ready.');
      }
    } catch (err: any) {
      setPairError(err.message || 'Connection error');
    } finally {
      setPairLoading(false);
    }
  };

  const getInitials = (name: string) => {
    if (!name) return 'W';
    if (name.startsWith('+')) {
      const parts = name.split(' ');
      return parts[0] || '+';
    }
    const trimmed = name.trim();
    const firstLetterMatch = trimmed.match(/[A-Za-z0-9\u00C0-\u024F\u0900-\u097F]/);
    return (firstLetterMatch ? firstLetterMatch[0] : trimmed.charAt(0) || 'W').toUpperCase();
  };

  const handleLogout = async () => {
    if (!window.confirm('Are you sure you want to log out of your WhatsApp session?')) {
      return;
    }
    setIsLoggingOut(true);
    try {
      await fetch(`${API_BASE}/api/logout`, { method: 'POST' });
      setConnectionStatus({ state: 'connecting' });
      setTab('connect');
      await fetchData();
    } catch (err) {
      console.error('Logout error:', err);
    } finally {
      setIsLoggingOut(false);
    }
  };

  const handleSync = async () => {
    setIsSyncing(true);
    try {
      const res = await fetch(`${API_BASE}/api/sync`, { method: 'POST' });
      const data = await res.json();
      if (data.syncStatus) {
        setSyncStatus(data.syncStatus);
      }
      await fetchData();
    } catch (err) {
      console.error('Sync error:', err);
    } finally {
      setTimeout(() => setIsSyncing(false), 800);
    }
  };

  const handleApplyChatScopeAndSync = async (chosenScope: ChatScope, shouldSync = true) => {
    setIsApplyingScope(true);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(`${API_BASE}/api/settings/chat-scope`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: chosenScope }),
        signal: controller.signal
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => ({}));
      const appliedScope = (data.scope || chosenScope) as ChatScope;
      setChatScope(appliedScope);
      setPendingScope(appliedScope);
      setChatScopeConfigured(true);
      setShowScopePrompt(false);
      setChatFilter(appliedScope === 'groups' ? 'group' : appliedScope === 'direct' ? 'direct' : 'all');
      chatMessagesCacheRef.current.clear();

      if (shouldSync) {
        void handleSync();
      } else {
        void fetchData();
      }
    } catch (err) {
      console.error('Chat scope update error:', err);
      alert('Could not reach the local WhatsApp server to apply chat scope. Please refresh and try again.');
    } finally {
      clearTimeout(timeoutId);
      setIsApplyingScope(false);
    }
  };

  const handleAddWatchedPerson = async () => {
    const picked = selectedContactOption
      ? contactSuggestions.find(c => (c.jid || c.phone || c.name) === selectedContactOption)
      : null;
    const nameToAdd = watchName.trim() || picked?.name || '';
    const phoneToAdd = watchPhone.trim() || picked?.phone || '';

    if (!nameToAdd && !phoneToAdd && !picked?.jid) {
      alert('Please select a contact or enter a name / phone number');
      return;
    }

    try {
      const res = await fetch(`${API_BASE}/api/watched-people`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: nameToAdd,
          phone: phoneToAdd,
          jid: picked?.jid || undefined,
          lid: picked?.lid || undefined
        })
      });
      const data = await res.json().catch(() => ({}));
      if (Array.isArray(data.people)) setWatchedPeople(data.people);
      setWatchName('');
      setWatchPhone('');
      setSelectedContactOption('');
      setShowWatchFields(false);
    } catch (e) {
      console.error('Add watched person error:', e);
    }
  };

  const handleRemoveWatchedPerson = async (id: number) => {
    try {
      const res = await fetch(`${API_BASE}/api/watched-people/${id}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (Array.isArray(data.people)) setWatchedPeople(data.people);
    } catch (e) {
      console.error('Remove watched person error:', e);
    }
  };

  const handleScanAlerts = async () => {
    setIsScanningAlerts(true);
    try {
      const res = await fetch(`${API_BASE}/api/alerts/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days: 30 })
      });
      const data = await res.json().catch(() => ({}));
      if (Array.isArray(data.alerts)) setAlerts(data.alerts);
      if (data.counts) setAlertCounts(data.counts);
    } catch (e) {
      console.error('Scan alerts error:', e);
    } finally {
      setIsScanningAlerts(false);
    }
  };

  const handleSendAlertReply = async (a: GroupAlert) => {
    if (!alertReplyText.trim()) return;
    setIsSendingAlertReply(true);
    try {
      await fetch(`${API_BASE}/api/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatJid: a.chat_jid,
          text: alertReplyText.trim(),
          quotedMsgId: a.message_id,
          quotedParticipant: a.sender_jid || undefined,
          quotedText: a.message_text || ''
        })
      });
      setAlertReplyText('');
      setAlertReplyTargetId(null);
      await fetchAlertsAndWatched();
    } catch (e) {
      console.error('Send alert reply error:', e);
    } finally {
      setIsSendingAlertReply(false);
    }
  };

  const selectedChat =
    chats.find(c => c.jid === selectedChatJid) ||
    (directChatPreview?.jid === selectedChatJid ? directChatPreview : undefined);
  const isChatGroup = Boolean(selectedChat?.is_group ?? selectedChat?.jid?.endsWith('@g.us'));
  const isDarkChat = chatTheme === 'dark';

  const groupChats = chats.filter(c => Boolean(c.is_group ?? c.jid.endsWith('@g.us')));
  const directChats = chats.filter(c => !Boolean(c.is_group ?? c.jid.endsWith('@g.us')));

  const filteredChats = chats
    .filter(c => {
      const isGroup = Boolean(c.is_group ?? c.jid.endsWith('@g.us'));
      if (chatFilter === 'group') return isGroup;
      if (chatFilter === 'direct') return !isGroup;
      return true;
    })
    .filter(c => (c.name || c.jid).toLowerCase().includes(chatSearch.toLowerCase()))
    .sort((a, b) => (b.last_message_time || 0) - (a.last_message_time || 0));

  const checkMessageMatchesRule = (
    text: string,
    rule: Rule,
    isGroup: boolean,
    owner: { name: string; phone: string; lid?: string }
  ) => {
    if (rule.enabled !== 1) return { matched: false, matchedKeywords: [] as string[], matchedMention: false };
    if (!text || !text.trim()) return { matched: false, matchedKeywords: [] as string[], matchedMention: false };

    // Condition check
    if (rule.condition && rule.condition.includes('not a group') && isGroup) {
      return { matched: false, matchedKeywords: [] as string[], matchedMention: false };
    }
    if (rule.condition && rule.condition.includes('group') && !rule.condition.includes('not a group') && !isGroup) {
      return { matched: false, matchedKeywords: [] as string[], matchedMention: false };
    }

    const lower = text.toLowerCase();

    // 1. Keyword matching
    const words = (rule.keyword || '')
      .split(',')
      .map(k => k.trim().toLowerCase())
      .filter(Boolean);
    const matchedKeywords = words.filter(w => lower.includes(w));
    const keywordMatched = matchedKeywords.length > 0;

    // 2. Mention matching
    let matchedMention = false;
    const mentionType = rule.mention || 'none';
    if (mentionType === 'all') {
      matchedMention = /@(?:all|everyone|here|channel)\b/i.test(text);
    } else if (mentionType === 'owner') {
      const ownerName = (owner.name || '').toLowerCase().trim();
      if (ownerName) {
        if (lower.includes(`@${ownerName}`)) matchedMention = true;
        const firstWord = ownerName.split(' ')[0];
        if (firstWord && firstWord.length >= 3 && lower.includes(`@${firstWord}`)) matchedMention = true;
      }
      const cleanPhone = (owner.phone || '').replace(/\D/g, '');
      if (cleanPhone) {
        if (lower.includes(`@${cleanPhone}`) || lower.includes(cleanPhone)) matchedMention = true;
        const last10 = cleanPhone.slice(-10);
        if (last10 && lower.includes(last10)) matchedMention = true;
      }
      if (owner.lid && lower.includes(owner.lid.toLowerCase())) {
        matchedMention = true;
      }
      if (/\b@me\b/i.test(lower) || /\b@you\b/i.test(lower)) {
        matchedMention = true;
      }
    } else if (mentionType === 'anyone') {
      matchedMention = /@(?:\+?[0-9\s]{8,20}|[A-Za-z0-9_.-]+)/.test(text);
    }

    let matched = false;
    if (words.length > 0 && mentionType !== 'none') {
      matched = keywordMatched && matchedMention;
    } else if (words.length > 0) {
      matched = keywordMatched;
    } else if (mentionType !== 'none') {
      matched = matchedMention;
    }

    return { matched, matchedKeywords, matchedMention };
  };

  interface MatchedRuleItem {
    rule: Rule;
    count: number;
    matchingMessageIds: Set<string>;
    matchedKeywords: string[];
    matchedMentions: boolean;
  }

  // Scan across ALL messages in the selected chat
  const matchedRulesList: MatchedRuleItem[] = React.useMemo(() => {
    if (!selectedChat || messages.length === 0) return [];
    const items: MatchedRuleItem[] = [];

    for (const r of rules) {
      if (r.enabled !== 1) continue;

      let count = 0;
      const matchingMessageIds = new Set<string>();
      const keywordSet = new Set<string>();
      let hasMentions = false;

      for (const msg of messages) {
        const res = checkMessageMatchesRule(msg.text, r, isChatGroup, ownerInfo);
        if (res.matched) {
          count++;
          matchingMessageIds.add(msg.id);
          res.matchedKeywords.forEach(k => keywordSet.add(k));
          if (res.matchedMention) hasMentions = true;
        }
      }

      if (count > 0) {
        items.push({
          rule: r,
          count,
          matchingMessageIds,
          matchedKeywords: Array.from(keywordSet),
          matchedMentions: hasMentions
        });
      }
    }

    return items;
  }, [selectedChat, messages, rules, isChatGroup, ownerInfo]);

  // Active filtered rule if user clicked one to filter messages in the conversation
  const [filterIsolateOnly, setFilterIsolateOnly] = useState<boolean>(false);
  const activeFilteredRuleItem = matchedRulesList.find(item => item.rule.id === filterRuleId);
  const matchingMessagesInChat = React.useMemo(() => {
    if (!activeFilteredRuleItem) return [];
    return messages.filter(m => activeFilteredRuleItem.matchingMessageIds.has(m.id));
  }, [activeFilteredRuleItem, messages]);

  useEffect(() => {
    if (!targetHighlightMsgId || matchingMessagesInChat.length === 0) return;
    const idx = matchingMessagesInChat.findIndex(m => m.id === targetHighlightMsgId);
    if (idx >= 0) {
      setFilterMatchIdx(idx);
    }
  }, [targetHighlightMsgId, matchingMessagesInChat]);

  useEffect(() => {
    if (!targetHighlightMsgId || isChatLoading || messages.length === 0) return;
    if (pendingTargetScrollRef.current !== targetHighlightMsgId) return;

    const targetId = targetHighlightMsgId;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        const container = chatScrollContainerRef.current;
        const el = matchedMsgRefsMap.current.get(targetId);
        if (container && el) {
          const cRect = container.getBoundingClientRect();
          const eRect = el.getBoundingClientRect();
          const targetTop = container.scrollTop + (eRect.top - cRect.top) - (container.clientHeight / 2) + (eRect.height / 2);
          container.scrollTop = Math.max(0, targetTop);
          pendingTargetScrollRef.current = null;
        }
      }, 60);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer) clearTimeout(timer);
    };
  }, [targetHighlightMsgId, isChatLoading, messages]);

  const displayedMessages = activeFilteredRuleItem && filterIsolateOnly
    ? matchingMessagesInChat
    : messages;

  const formatChatDate = (timestamp: number) => {
    if (!timestamp) return '';
    const date = new Date(timestamp);
    if (isNaN(date.getTime())) return '';
    const now = new Date();

    const isSameDay = (d1: Date, d2: Date) =>
      d1.getFullYear() === d2.getFullYear() &&
      d1.getMonth() === d2.getMonth() &&
      d1.getDate() === d2.getDate();

    const dayName = date.toLocaleDateString('en-US', { weekday: 'long' });
    const dateStr = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

    if (isSameDay(date, now)) {
      return `Today, ${dateStr}`;
    }

    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (isSameDay(date, yesterday)) {
      return `Yesterday, ${dateStr}`;
    }

    return `${dayName}, ${dateStr}`;
  };

  interface MessageDayGroup {
    dateKey: string;
    dateLabel: string;
    timestamp: number;
    messages: Message[];
  }

  const messageDayGroups = React.useMemo<MessageDayGroup[]>(() => {
    const groups: MessageDayGroup[] = [];
    let currentGroup: MessageDayGroup | null = null;

    for (const m of displayedMessages) {
      const d = new Date(m.timestamp);
      const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

      if (!currentGroup || currentGroup.dateKey !== dateKey) {
        currentGroup = {
          dateKey,
          dateLabel: formatChatDate(m.timestamp),
          timestamp: m.timestamp,
          messages: []
        };
        groups.push(currentGroup);
      }
      currentGroup.messages.push(m);
    }
    return groups;
  }, [displayedMessages]);

  // All active keywords to highlight across the chat
  const allActiveKeywords = React.useMemo(() => {
    const set = new Set<string>();
    matchedRulesList.forEach(item => item.matchedKeywords.forEach(k => set.add(k)));
    return Array.from(set);
  }, [matchedRulesList]);

  const highlightKeyword = (text: string, keywords: string) => {
    if (!keywords || !keywords.trim()) return text;
    const words = keywords.split(',').map(k => k.trim()).filter(Boolean);
    if (words.length === 0) return text;
    const escaped = words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const splitRegex = new RegExp(`(${escaped})`, 'gi');
    const matchRegex = new RegExp(`^(${escaped})$`, 'i');
    const parts = text.split(splitRegex);
    return parts.map((part, i) =>
      matchRegex.test(part) ? <mark key={i} style={{ background: '#FEF08A', color: '#854D0E', padding: '0 2px', borderRadius: '3px' }}>{part}</mark> : part
    );
  };

  // Split message text into mention / non-mention segments. Mention names come from
  // the server (resolved from @<lid> storage form), longest-name-first so multi-word
  // names match before their prefixes.
  const splitByMentions = (text: string, mentions: string[]): Array<{ str: string; isMention: boolean }> => {
    const names = Array.from(new Set(mentions.filter(Boolean))).sort((a, b) => b.length - a.length);
    const segs: Array<{ str: string; isMention: boolean }> = [];
    if (names.length === 0) return [{ str: text, isMention: false }];
    let i = 0;
    while (i < text.length) {
      if (text[i] === '@') {
        const name = names.find(n => text.startsWith(n, i + 1));
        if (name) {
          segs.push({ str: '@' + name, isMention: true });
          i += 1 + name.length;
          continue;
        }
      }
      let j = i;
      while (j < text.length && !(text[j] === '@' && names.some(n => text.startsWith(n, j + 1)))) j++;
      segs.push({ str: text.slice(i, j), isMention: false });
      i = j;
    }
    return segs;
  };

  const renderMessageContent = (
    text: string,
    activeKeywords: string[],
    _owner: { name: string; phone: string; lid?: string },
    mentions: string[] = [],
    isDark = false,
    mentionTargets: Record<string, string> = {},
    onMentionClick?: (targetJid: string | undefined, mentionName: string) => void
  ) => {
    if (!text || !text.trim()) return null;
    const mentionList = Array.from(new Set([...mentions, ...Object.keys(mentionTargets)]));
    const segs = splitByMentions(text, mentionList);
    if (segs.length === 1 && !segs[0].isMention) {
      return highlightKeyword(text, activeKeywords.join(','));
    }
    return segs.map((seg, idx) => {
      if (!seg.isMention) {
        return <React.Fragment key={idx}>{highlightKeyword(seg.str, activeKeywords.join(','))}</React.Fragment>;
      }
      const mentionName = seg.str.slice(1);
      const targetJid = mentionTargets[mentionName];
      const clickable = Boolean(onMentionClick);
      if (!clickable) {
        return <span key={idx} style={{ color: isDark ? '#53BDEB' : '#0B57D0', fontWeight: 500 }}>{seg.str}</span>;
      }
      return (
        <button
          key={idx}
          type="button"
          title={`Open direct chat with ${mentionName}`}
          onClick={e => {
            e.stopPropagation();
            onMentionClick?.(targetJid, mentionName);
          }}
          style={{
            background: 'none',
            border: 'none',
            padding: 0,
            margin: 0,
            font: 'inherit',
            color: isDark ? '#53BDEB' : '#0B57D0',
            fontWeight: 500,
            cursor: 'pointer',
            display: 'inline',
            textAlign: 'left',
            textDecoration: 'none'
          }}
          onMouseEnter={e => { e.currentTarget.style.textDecoration = 'underline'; }}
          onMouseLeave={e => { e.currentTarget.style.textDecoration = 'none'; }}
        >
          {seg.str}
        </button>
      );
    });
  };

  const formatMessageTime = (timestamp?: number | null) => {
    if (!timestamp || timestamp <= 0) return '';
    const date = new Date(timestamp);
    if (isNaN(date.getTime())) return '';
    return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  };

  const formatChatListTime = (timestamp?: number | null) => {
    if (!timestamp || timestamp <= 0) return '';
    const date = new Date(timestamp);
    if (isNaN(date.getTime())) return '';

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const yesterdayStart = todayStart - 86400000;
    const weekStart = todayStart - 6 * 86400000;

    if (date.getTime() >= todayStart) {
      // Today: show time with AM/PM e.g. 3:25 PM, 9:05 AM (no leading zeros)
      return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
    } else if (date.getTime() >= yesterdayStart) {
      return 'Yesterday';
    } else if (date.getTime() >= weekStart) {
      return date.toLocaleDateString('en-US', { weekday: 'short' });
    } else {
      return date.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' });
    }
  };

  const handleChatScroll = () => {
    const container = chatScrollContainerRef.current;
    if (!container || messages.length === 0) return;

    // Show scroll-to-bottom arrow button when user is scrolled up > 120px
    const isScrolledUp = container.scrollHeight - container.scrollTop - container.clientHeight > 120;
    setShowScrollBottomBtn(isScrolledUp);
  };

  const scrollToBottom = () => {
    if (chatScrollContainerRef.current) {
      chatScrollContainerRef.current.scrollTo({
        top: chatScrollContainerRef.current.scrollHeight,
        behavior: 'smooth'
      });
    } else if (messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
    setShowScrollBottomBtn(false);
  };



  const isConnected = connectionStatus.state === 'connected';

  // Resolve connected account display profile (Name & Phone with fallbacks)
  const getConnectedProfile = () => {
    const rawPhone = connectionStatus.phone || ownerInfo.phone || (connectionStatus.user && /^\d+$/.test(connectionStatus.user.replace(/\D/g, '')) ? connectionStatus.user : '');
    const formattedPhone = formatPhoneNumber(rawPhone);

    const rawName = (connectionStatus.user && connectionStatus.user.trim()) || (ownerInfo.name && ownerInfo.name.trim()) || '';

    const isInvalidName = 
      !rawName ||
      rawName === 'WhatsApp User' ||
      rawName === 'Account Owner' ||
      rawName === 'Me' ||
      rawName.includes('@') ||
      /^\+?\d[\d\s\-()]+$/.test(rawName); // pure phone number or digits

    const displayName = isInvalidName ? (formattedPhone || 'WhatsApp Account') : rawName;
    const showPhoneSubline = !isInvalidName && Boolean(formattedPhone);

    return { displayName, formattedPhone, showPhoneSubline };
  };

  return (
    <div className="app-container">
      {/* Sidebar */}
      <div className="sb">
        <div className="sb-brand">
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <path
              fill="#25D366"
              d="M12.04 2c-5.46 0-9.91 4.45-9.91 9.91 0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.816 9.816 0 0012.04 2z"
            />
            <path
              fill="#FFFFFF"
              fillRule="evenodd"
              clipRule="evenodd"
              d="M8.53 7.47c-.2-.45-.41-.46-.6-.47-.16-.01-.34-.01-.52-.01-.18 0-.48.07-.73.34-.25.27-.96.94-.96 2.3 0 1.35.98 2.66 1.12 2.85.14.19 1.93 2.95 4.68 4.14.65.28 1.16.45 1.56.58.66.21 1.26.18 1.74.11.53-.08 1.63-.67 1.86-1.31.23-.64.23-1.19.16-1.31-.07-.12-.25-.19-.52-.33-.27-.14-1.63-.8-1.88-.89-.25-.09-.44-.14-.62.14-.18.28-.71.89-.87 1.07-.16.19-.32.21-.59.08-.27-.14-1.14-.42-2.17-1.34-.8-.72-1.35-1.6-1.51-1.87-.16-.27-.02-.42.12-.55.12-.12.27-.32.41-.47.14-.16.18-.27.27-.45.09-.19.05-.35-.02-.49-.08-.14-.61-1.48-.84-2.03z"
            />
          </svg>
          <div>
            <div style={{ fontWeight: 700, color: '#fff', fontSize: '16px' }}>WAutomate</div>
          </div>
        </div>

        <button className={`sb-nav-item ${tab === 'dashboard' ? 'active' : ''}`} onClick={() => setTab('dashboard')}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
            <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />
          </svg>
          Dashboard
        </button>

        <button className={`sb-nav-item ${tab === 'inbox' ? 'active' : ''}`} onClick={() => setTab('inbox')}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
            <path d="M4 5h16v11H9l-5 4z" />
          </svg>
          Inbox
        </button>

        <button className={`sb-nav-item ${tab === 'alerts' ? 'active' : ''}`} onClick={() => setTab('alerts')}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
            <path d="M13.73 21a2 2 0 0 1-3.46 0" />
          </svg>
          <span style={{ flex: 1 }}>Alerts</span>
          {alertCounts.pending > 0 && (
            <span
              style={{
                background: tab === 'alerts' ? '#06241D' : '#EF4444',
                color: '#FFFFFF',
                fontSize: '10px',
                fontWeight: 700,
                padding: '1px 7px',
                borderRadius: '9999px',
                lineHeight: '16px'
              }}
            >
              {alertCounts.pending}
            </span>
          )}
        </button>

        <button className={`sb-nav-item ${tab === 'audit' ? 'active' : ''}`} onClick={() => setTab('audit')}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2" />
            <rect x="9" y="3" width="6" height="4" rx="1" />
            <path d="M9 12h6M9 16h4" />
          </svg>
          Audit Log
        </button>

        <button className={`sb-nav-item ${tab === 'automations' ? 'active' : ''}`} onClick={() => setTab('automations')}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
            <path d="M13 3L5 14h6l-1 7 8-11h-6z" />
          </svg>
          Automations
        </button>

        <button className={`sb-nav-item ${tab === 'search' ? 'active' : ''}`} onClick={() => setTab('search')}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
            <path d="M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-5-5" />
          </svg>
          Search
        </button>

        <button className={`sb-nav-item ${tab === 'connect' ? 'active' : ''}`} onClick={() => setTab('connect')}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
            <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h3v3h-3zM19 19h1" />
          </svg>
          Connect
        </button>

        <button className={`sb-nav-item ${tab === 'settings' ? 'active' : ''}`} onClick={() => setTab('settings')}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
          Settings
        </button>

        {isConnected ? (() => {
          const profile = getConnectedProfile();
          const firstChar = profile.displayName ? profile.displayName.charAt(0).toUpperCase() : '';
          const isLetterInitial = /^[A-Z]$/.test(firstChar);

          return (
            <div
              className="sb-footer"
              style={{
                flexDirection: 'column',
                gap: '10px',
                alignItems: 'stretch',
                padding: '12px',
                background: 'rgba(255, 255, 255, 0.05)',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                borderRadius: '14px'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                {/* Profile Icon / Avatar */}
                <div
                  style={{
                    width: '38px',
                    height: '38px',
                    borderRadius: '50%',
                    background: 'linear-gradient(135deg, #25D366 0%, #128C7E 100%)',
                    color: '#FFFFFF',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 700,
                    fontSize: '16px',
                    flexShrink: 0,
                    boxShadow: '0 2px 8px rgba(37, 211, 102, 0.25)',
                    border: '1.5px solid rgba(255, 255, 255, 0.2)'
                  }}
                >
                  {isLetterInitial ? (
                    firstChar
                  ) : (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                      <circle cx="12" cy="7" r="4" />
                    </svg>
                  )}
                </div>

                {/* Name & Phone details */}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{
                      color: '#FFFFFF',
                      fontSize: '13px',
                      fontWeight: 600,
                      lineHeight: '1.3',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                    title={profile.displayName}
                  >
                    {profile.displayName}
                  </div>
                  {profile.showPhoneSubline && (
                    <div
                      style={{
                        color: 'rgba(255, 255, 255, 0.6)',
                        fontSize: '11px',
                        fontWeight: 400,
                        lineHeight: '1.3',
                        marginTop: '2px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                      title={profile.formattedPhone}
                    >
                      {profile.formattedPhone}
                    </div>
                  )}
                </div>
              </div>

              {/* Log Out Button */}
              <button
                onClick={handleLogout}
                disabled={isLoggingOut}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  padding: '6px 10px',
                  fontSize: '11px',
                  fontWeight: 600,
                  color: '#EF4444',
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.25)',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                  marginTop: '2px'
                }}
                title="Log out of this session"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
                </svg>
                {isLoggingOut ? 'Logging out...' : 'Log Out'}
              </button>
            </div>
          );
        })() : (
          <div style={{ marginTop: 'auto' }} />
        )}
      </div>

      {/* Main Content Area */}
      <div className={`main-content${tab === 'inbox' ? ' main-content-inbox' : ''}`}>
        {/* ==================== DASHBOARD TAB ==================== */}
        {tab === 'dashboard' && (
          <>
            <div className="header-row">
              <div>
                <h1 className="h1">Dashboard</h1>
                <div className="mut">Real-time overview of your connected WhatsApp session</div>
              </div>
              <span className={`pill ${isConnected ? 'pill-connected' : connectionStatus.state === 'qr_ready' ? 'pill-connecting' : 'pill-disconnected'}`}>
                ● {isConnected ? 'Connected' : connectionStatus.state === 'qr_ready' ? 'Scan QR Code' : 'Connecting'}
              </span>
            </div>

            <div className="row">
              <div className="card" style={{ flex: 1 }}>
                <div className="mut">Messages synced</div>
                <div className="big">{stats.messagesSynced.toLocaleString()}</div>
              </div>
              <div className="card" style={{ flex: 1 }}>
                <div className="mut">Active rules</div>
                <div className="big">{rules.filter(r => r.enabled === 1).length}</div>
              </div>
              <div className="card" style={{ flex: 1 }}>
                <div className="mut">Auto-replies today</div>
                <div className="big">{stats.autoRepliesToday}</div>
              </div>
              <div className="card" style={{ flex: 1 }}>
                <div className="mut">Delivery rate</div>
                <div className="big">{stats.deliveryRate}</div>
              </div>
            </div>

            <div className="row" style={{ flex: 1, minHeight: '340px' }}>
              <div className="card" style={{ flex: 2, display: 'flex', flexDirection: 'column' }}>
                <div style={{ fontWeight: 700, fontSize: '14px' }}>Messages this week (Live)</div>
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: '14px', flex: 1, marginTop: '16px', minHeight: '190px' }}>
                  {(stats.weeklyActivity || [
                    { day: 'Mon', count: 0, heightPercent: 4 },
                    { day: 'Tue', count: 0, heightPercent: 4 },
                    { day: 'Wed', count: 0, heightPercent: 4 },
                    { day: 'Thu', count: 0, heightPercent: 4 },
                    { day: 'Fri', count: 0, heightPercent: 4 },
                    { day: 'Sat', count: 0, heightPercent: 4 },
                    { day: 'Sun', count: 0, heightPercent: 4 },
                  ]).map((item, idx) => (
                    <div key={idx} style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100%', justifyContent: 'flex-end', alignItems: 'center' }}>
                      <span className="mut" style={{ fontSize: '10px', marginBottom: '4px' }}>{item.count > 0 ? item.count : ''}</span>
                      <div
                        style={{
                          width: '100%',
                          height: `${item.heightPercent}%`,
                          background: item.count > 0 ? '#25D366' : '#E2E8F0',
                          borderRadius: '8px 8px 3px 3px',
                          transition: 'height 0.4s ease'
                        }}
                      />
                    </div>
                  ))}
                </div>
                <div style={{ display: 'flex', gap: '14px', marginTop: '8px' }} className="mut">
                  {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day, i) => (
                    <span key={i} style={{ flex: 1, textAlign: 'center', fontSize: '11px' }}>{day}</span>
                  ))}
                </div>
              </div>

              <div className="card" style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
                <div style={{ fontWeight: 700, fontSize: '14px', marginBottom: '6px' }}>Recent triggers</div>
                <div style={{ overflowY: 'auto', flex: 1 }}>
                  {triggerLogs.length === 0 ? (
                    <div className="mut" style={{ textAlign: 'center', marginTop: '60px' }}>
                      No automated triggers recorded yet.<br />Matches will appear here as incoming messages trigger rules.
                    </div>
                  ) : (
                    triggerLogs.map((log, index) => (
                      <div className="li" key={log.id || index}>
                        <div className="av">
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
                          </svg>
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {log.contact_name || log.chat_jid}
                          </div>
                          <div className="mut" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {log.action_taken || log.rule_name}
                          </div>
                        </div>
                        <span className="mut" style={{ fontSize: '11px', flexShrink: 0 }}>
                          {Math.max(1, Math.round((Date.now() - (log.created_at || Date.now())) / 60000))}m
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </>
        )}

        {/* ==================== INBOX TAB ==================== */}
        {tab === 'inbox' && (
          <>
            <div className="header-row" style={{ alignItems: 'center', padding: '0 2px' }}>
              <h1 className="h1" style={{ margin: 0, fontSize: '16px', lineHeight: 1.2 }}>Inbox</h1>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <button
                  className="btn"
                  onClick={handleSync}
                  disabled={isSyncing || syncStatus.state === 'syncing'}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', height: '26px', padding: '0 11px' }}
                >
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ animation: (isSyncing || syncStatus.state === 'syncing') ? 'spin 0.75s linear infinite' : 'none' }}
                  >
                    <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
                  </svg>
                  {isSyncing || syncStatus.state === 'syncing' ? 'Syncing...' : 'Sync Now'}
                </button>
              </div>
            </div>

            <div className="row" style={{ flex: 1, minHeight: 0, minWidth: 0, width: '100%', overflow: 'hidden', gap: '10px' }}>
              {/* Chat list */}
              <div
                className={`card${isDarkChat ? ' inbox-dark-list' : ''}`}
                style={{
                  width: '268px',
                  minWidth: '268px',
                  maxWidth: '268px',
                  flexShrink: 0,
                  padding: '12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                  overflow: 'hidden',
                  background: isDarkChat ? '#111B21' : '#ffffff',
                  borderColor: isDarkChat ? '#222E35' : '#E1EBE5',
                  color: isDarkChat ? '#E9EDEF' : '#0B1F1A'
                }}
              >
                {/* Chat type filter tabs */}
                <div style={{ display: 'flex', background: isDarkChat ? '#202C33' : '#F1F5F9', padding: '3px', borderRadius: '10px', gap: '2px' }}>
                  {chatScope === 'all' && (
                    <button
                      type="button"
                      onClick={() => setChatFilter('all')}
                      style={{
                        flex: 1,
                        padding: '6px 2px',
                        fontSize: '11px',
                        fontWeight: chatFilter === 'all' ? 700 : 500,
                        color: isDarkChat
                          ? (chatFilter === 'all' ? '#E9EDEF' : '#8696A0')
                          : (chatFilter === 'all' ? '#0F172A' : '#64748B'),
                        background: chatFilter === 'all' ? (isDarkChat ? '#2A3942' : '#FFFFFF') : 'transparent',
                        borderRadius: '7px',
                        border: 'none',
                        cursor: 'pointer',
                        boxShadow: chatFilter === 'all' ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
                        transition: 'all 0.15s ease',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '5px'
                      }}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                      </svg>
                      <span>All ({chats.length})</span>
                    </button>
                  )}
                  {(chatScope === 'all' || chatScope === 'direct') && (
                    <button
                      type="button"
                      onClick={() => setChatFilter('direct')}
                      style={{
                        flex: 1,
                        padding: '6px 2px',
                        fontSize: '11px',
                        fontWeight: chatFilter === 'direct' ? 700 : 500,
                        color: isDarkChat
                          ? (chatFilter === 'direct' ? '#E9EDEF' : '#8696A0')
                          : (chatFilter === 'direct' ? '#0F172A' : '#64748B'),
                        background: chatFilter === 'direct' ? (isDarkChat ? '#2A3942' : '#FFFFFF') : 'transparent',
                        borderRadius: '7px',
                        border: 'none',
                        cursor: 'pointer',
                        boxShadow: chatFilter === 'direct' ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
                        transition: 'all 0.15s ease',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '5px'
                      }}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
                        <circle cx="12" cy="7" r="4" />
                      </svg>
                      <span>Direct ({directChats.length})</span>
                    </button>
                  )}
                  {(chatScope === 'all' || chatScope === 'groups') && (
                    <button
                      type="button"
                      onClick={() => setChatFilter('group')}
                      style={{
                        flex: 1,
                        padding: '6px 2px',
                        fontSize: '11px',
                        fontWeight: chatFilter === 'group' ? 700 : 500,
                        color: isDarkChat
                          ? (chatFilter === 'group' ? '#53BDEB' : '#8696A0')
                          : (chatFilter === 'group' ? '#0284C7' : '#64748B'),
                        background: chatFilter === 'group' ? (isDarkChat ? '#2A3942' : '#FFFFFF') : 'transparent',
                        borderRadius: '7px',
                        border: 'none',
                        cursor: 'pointer',
                        boxShadow: chatFilter === 'group' ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
                        transition: 'all 0.15s ease',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '5px'
                      }}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                        <circle cx="9" cy="7" r="4" />
                        <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                        <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                      </svg>
                      <span>Groups ({groupChats.length})</span>
                    </button>
                  )}
                </div>

                <input
                  className="in"
                  style={{
                    width: '100%',
                    background: isDarkChat ? '#202C33' : '#ffffff',
                    color: isDarkChat ? '#E9EDEF' : '#0B1F1A',
                    borderColor: isDarkChat ? '#2A3942' : '#D3DFD9'
                  }}
                  placeholder={`Search ${chatFilter === 'group' ? 'groups' : chatFilter === 'direct' ? 'direct chats' : 'all chats'}...`}
                  value={chatSearch}
                  onChange={e => setChatSearch(e.target.value)}
                />

                <div style={{ overflowY: 'auto', flex: 1, paddingRight: '6px' }}>
                  {filteredChats.length === 0 ? (
                    <div className="mut" style={{ textAlign: 'center', marginTop: '60px', padding: '0 8px', fontSize: '13px', color: isDarkChat ? '#8696A0' : undefined }}>
                      {chatSearch
                        ? 'No matching chats found.'
                        : chatFilter === 'group'
                        ? 'No group chats found in your account.'
                        : chatFilter === 'direct'
                        ? 'No direct chats found.'
                        : 'No chats synced yet.'}
                    </div>
                  ) : (
                    filteredChats.map(chat => {
                      const isGroup = Boolean(chat.is_group ?? chat.jid.endsWith('@g.us'));
                      // When a rule-match jump is active, the drilldown card is the highlighted one; don't double-highlight here
                      const isSelected = selectedChatJid === chat.jid && !targetHighlightMsgId;
                      const timeStr = formatChatListTime(chat.last_message_time);
                      const hasUnread = Boolean(chat.unread_count && chat.unread_count > 0);

                      return (
                        <div
                          className="li"
                          key={chat.jid}
                          style={{
                            padding: '9px 10px',
                            borderRadius: '12px',
                            marginBottom: '3px',
                            background: isSelected
                              ? (isDarkChat ? (isGroup ? '#133245' : '#2A3942') : (isGroup ? '#F0F9FF' : '#E9F5EF'))
                              : 'transparent',
                            border: isSelected
                              ? (isDarkChat ? (isGroup ? '1px solid #1E4E68' : '1px solid #3B4A54') : (isGroup ? '1px solid #BAE6FD' : '1px solid #C6E7D5'))
                              : '1px solid transparent',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '10px',
                            transition: 'all 0.15s ease',
                            userSelect: 'none'
                          }}
                          onClick={() => handleSelectChat(chat.jid)}
                        >
                          {/* Avatar: real WhatsApp DP with initials fallback */}
                          <Avatar
                            jid={chat.jid}
                            initials={getInitials(chat.name || 'W')}
                            isGroup={isGroup}
                            version={chat.avatar_ver}
                            size={36}
                          />

                          <div style={{ flex: 1, minWidth: 0 }}>
                            {/* Top row: Name + GROUP badge + Message Time */}
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, overflow: 'hidden' }}>
                                <span
                                  style={{
                                    fontWeight: hasUnread ? 700 : 600,
                                    fontSize: '13px',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                    color: isDarkChat
                                      ? '#E9EDEF'
                                      : (hasUnread ? '#0F172A' : '#1E293B')
                                  }}
                                  title={chat.name || (isGroup ? 'Group Chat' : chat.jid.split('@')[0])}
                                >
                                  {chat.name || (isGroup ? 'Group Chat' : chat.jid.split('@')[0])}
                                </span>
                                {isGroup && (
                                  <span style={{
                                    background: isDarkChat ? '#133245' : '#E0F2FE',
                                    color: isDarkChat ? '#53BDEB' : '#0369A1',
                                    fontSize: '9px',
                                    fontWeight: 700,
                                    padding: '1px 5px',
                                    borderRadius: '4px',
                                    textTransform: 'uppercase',
                                    letterSpacing: '0.4px',
                                    flexShrink: 0
                                  }}>
                                    Group
                                  </span>
                                )}
                              </div>
                              {timeStr && (
                                <span
                                  style={{
                                    fontSize: '11px',
                                    color: hasUnread ? '#25D366' : (isDarkChat ? '#8696A0' : '#94A3B8'),
                                    fontWeight: hasUnread ? 600 : 400,
                                    flexShrink: 0,
                                    marginLeft: '6px'
                                  }}
                                >
                                  {timeStr}
                                </span>
                              )}
                            </div>

                            {/* Bottom row: Message Snippet + Unread Badge */}
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', marginTop: '3px' }}>
                              <span
                                style={{
                                  fontSize: '11px',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  flex: 1,
                                  color: isDarkChat
                                    ? (hasUnread ? '#D1D7DB' : '#8696A0')
                                    : (hasUnread ? '#334155' : '#64748B'),
                                  fontWeight: hasUnread ? 500 : 400
                                }}
                              >
                                {chat.last_message ? (
                                  chat.last_message.startsWith('📎') ? (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                                      </svg>
                                      {chat.last_message.replace('📎', '').trim()}
                                    </span>
                                  ) : (
                                    chat.last_message
                                  )
                                ) : (
                                  'No messages'
                                )}
                              </span>
                              {hasUnread && (
                                <span
                                  style={{
                                    background: '#25D366',
                                    color: '#FFFFFF',
                                    borderRadius: '10px',
                                    minWidth: '18px',
                                    height: '18px',
                                    padding: '0 5px',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    fontSize: '10px',
                                    fontWeight: 700,
                                    flexShrink: 0,
                                    marginLeft: '4px'
                                  }}
                                >
                                  {chat.unread_count}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Chat Conversation View */}
              <div
                className="card"
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  background: isDarkChat ? '#111B21' : '#FFFFFF',
                  borderColor: isDarkChat ? '#222E35' : '#E1EBE5',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 0,
                  padding: 0,
                  position: 'relative'
                }}
              >
                {selectedChat ? (
                  <>
                    <div style={{
                      fontWeight: 700,
                      fontSize: '14px',
                      padding: '12px 14px 10px 14px',
                      background: isDarkChat ? '#111B21' : '#FFFFFF',
                      borderBottom: `1px solid ${isDarkChat ? '#222E35' : 'rgba(0,0,0,0.06)'}`,
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexShrink: 0
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <Avatar
                          jid={selectedChat.jid}
                          initials={getInitials(selectedChat.name || 'W')}
                          isGroup={isChatGroup}
                          version={selectedChat.avatar_ver}
                          size={32}
                        />
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span style={{ fontWeight: 700, fontSize: '15px', color: isDarkChat ? '#E9EDEF' : '#0F172A' }}>
                              {selectedChat.name || (isChatGroup ? 'Group Chat' : selectedChat.jid)}
                            </span>
                            {isChatGroup && (
                              <span style={{
                                background: isDarkChat ? '#133245' : '#E0F2FE',
                                color: isDarkChat ? '#53BDEB' : '#0369A1',
                                fontSize: '10px',
                                fontWeight: 700,
                                padding: '2px 6px',
                                borderRadius: '4px',
                                textTransform: 'uppercase'
                              }}>
                                Group
                              </span>
                            )}
                          </div>
                          <div className="mut" style={{ fontSize: '11px', marginTop: '1px', color: isDarkChat ? '#8696A0' : undefined }}>
                            {isChatGroup ? 'WhatsApp Group Conversation' : (selectedChat.display_jid || 'Direct Contact')}
                          </div>
                        </div>
                      </div>

                      <span style={{
                        fontSize: '11px',
                        background: isDarkChat ? '#202C33' : (isChatGroup ? '#E0F2FE' : '#F0F5F2'),
                        color: isDarkChat ? (isChatGroup ? '#53BDEB' : '#AEBAC1') : (isChatGroup ? '#0369A1' : '#475569'),
                        padding: '4px 10px',
                        borderRadius: '8px',
                        fontWeight: 600,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px'
                      }}>
                        {isChatGroup ? (
                          <>
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                              <circle cx="9" cy="7" r="4" />
                              <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                              <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                            </svg>
                            Group Chat
                          </>
                        ) : (
                          <>
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                              <circle cx="12" cy="8" r="4" />
                              <path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1" />
                            </svg>
                            Direct 1-on-1 Chat
                          </>
                        )}
                      </span>
                    </div>

                    <div
                      className={`wa-chat-wallpaper${isDarkChat ? ' dark' : ''}`}
                      style={{
                        position: 'relative',
                        flex: 1,
                        minHeight: 0,
                        minWidth: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        padding: 0,
                        overflow: 'hidden'
                      }}
                    >
                    <div style={{ position: 'relative', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                    <div
                      ref={chatScrollContainerRef}
                      onScroll={handleChatScroll}
                      style={{
                        position: 'relative',
                        flex: 1,
                        minWidth: 0,
                        overflowY: 'auto',
                        overflowX: 'hidden',
                        overflowAnchor: 'none',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                        padding: '10px 18px 72px 14px'
                      }}
                    >
                      {/* Chat loading spinner */}
                      {isChatLoading ? (
                        <div style={{
                          flex: 1, display: 'flex', flexDirection: 'column',
                          alignItems: 'center', justifyContent: 'center', gap: '14px',
                          color: '#94A3B8', minHeight: '300px'
                        }}>
                          <style>{`@keyframes wa-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}`}</style>
                          <svg width="40" height="40" viewBox="0 0 50 50" style={{ animation: 'wa-spin 0.85s linear infinite' }}>
                            <circle cx="25" cy="25" r="20" fill="none" stroke="#25D366" strokeWidth="4.5" strokeDasharray="82 38" strokeLinecap="round"/>
                          </svg>
                          <span style={{ fontSize: '13px', fontWeight: 500, color: '#64748B' }}>Loading messages…</span>
                        </div>
                      ) : (
                      <>
                      {/* Active Rule Filter Banner with X/Y navigation */}
                      {activeFilteredRuleItem && (() => {
                        const total = matchingMessagesInChat.length;
                        const clampedIdx = Math.min(filterMatchIdx, Math.max(0, total - 1));
                        const scrollToMatch = (idx: number) => {
                          const msg = matchingMessagesInChat[idx];
                          if (!msg) return;
                          setTargetHighlightMsgId(msg.id);
                          const el = matchedMsgRefsMap.current.get(msg.id);
                          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        };
                        return (
                          <div style={{
                            position: 'sticky',
                            top: 0,
                            zIndex: 25,
                            margin: '0 0 8px 0',
                            padding: '6px 12px',
                            background: isDarkChat ? '#202C33' : '#FFFFFF',
                            border: `1px solid ${isDarkChat ? '#2A3942' : '#CBD5E1'}`,
                            boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
                            borderRadius: '8px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            fontSize: '12px',
                            color: isDarkChat ? '#E9EDEF' : '#0F172A',
                            flexShrink: 0,
                            gap: '8px'
                          }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', overflow: 'hidden' }}>
                              <span style={{ color: '#0284C7', display: 'inline-flex' }}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
                                </svg>
                              </span>
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>
                                Rule: <b>{activeFilteredRuleItem.rule.name}</b>
                              </span>
                              <button
                                type="button"
                                onClick={() => setFilterIsolateOnly(prev => !prev)}
                                style={{
                                  background: filterIsolateOnly ? '#DCFCE7' : '#F1F5F9',
                                  color: filterIsolateOnly ? '#15803D' : '#475569',
                                  border: '1px solid ' + (filterIsolateOnly ? '#86EFAC' : '#E2E8F0'),
                                  borderRadius: '4px',
                                  padding: '1px 6px',
                                  fontSize: '10px',
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                  marginLeft: '4px'
                                }}
                                title={filterIsolateOnly ? 'Show all messages in context' : 'Show only matched messages'}
                              >
                                {filterIsolateOnly ? 'Filtered only' : 'In context'}
                              </button>
                            </div>
                            {/* X/Y counter + navigation arrows */}
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0 }}>
                              <span style={{
                                fontWeight: 700,
                                fontSize: '12px',
                                color: '#1E40AF',
                                background: '#EFF6FF',
                                padding: '2px 8px',
                                borderRadius: '12px',
                                minWidth: '38px',
                                textAlign: 'center'
                              }}>
                                {total === 0 ? '0/0' : `${clampedIdx + 1}/${total}`}
                              </span>
                              <button type="button"
                                disabled={total === 0}
                                onClick={() => {
                                  const ni = clampedIdx > 0 ? clampedIdx - 1 : total - 1;
                                  setFilterMatchIdx(ni);
                                  scrollToMatch(ni);
                                }}
                                title="Previous match (<)"
                                style={{
                                  background: '#F8FAFC',
                                  border: '1px solid #CBD5E1',
                                  borderRadius: '5px',
                                  cursor: total > 0 ? 'pointer' : 'default',
                                  color: '#334155',
                                  padding: '2px 5px',
                                  display: 'flex',
                                  alignItems: 'center'
                                }}
                              >
                                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
                              </button>
                              <button type="button"
                                disabled={total === 0}
                                onClick={() => {
                                  const ni = clampedIdx < total - 1 ? clampedIdx + 1 : 0;
                                  setFilterMatchIdx(ni);
                                  scrollToMatch(ni);
                                }}
                                title="Next match (>)"
                                style={{
                                  background: '#F8FAFC',
                                  border: '1px solid #CBD5E1',
                                  borderRadius: '5px',
                                  cursor: total > 0 ? 'pointer' : 'default',
                                  color: '#334155',
                                  padding: '2px 5px',
                                  display: 'flex',
                                  alignItems: 'center'
                                }}
                              >
                                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
                              </button>
                              <button type="button"
                                onClick={() => {
                                  setFilterRuleId(null);
                                  setTargetHighlightMsgId(null);
                                }}
                                title="Close filter"
                                style={{
                                  background: '#F1F5F9',
                                  border: 'none',
                                  borderRadius: '4px',
                                  padding: '2px 7px',
                                  color: '#64748B',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                  fontSize: '12px',
                                  marginLeft: '2px'
                                }}
                              >✕</button>
                            </div>
                          </div>
                        );
                      })()}

                      {displayedMessages.length === 0 ? (
                        <div className="mut" style={{ textAlign: 'center', marginTop: '100px' }}>
                          {activeFilteredRuleItem ? 'No messages match this active rule filter.' : 'No messages in this chat yet.'}
                        </div>
                      ) : (
                        messageDayGroups.map(group => (
                          <div
                            key={group.dateKey}
                            className="chat-day-group"
                            style={{
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '8px',
                              position: 'relative',
                              width: '100%',
                              minWidth: 0
                            }}
                          >
                            {/* Static Date Separator - Always visible between day groups (like WhatsApp) */}
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'center',
                                margin: '12px 0 6px 0',
                                width: '100%',
                                pointerEvents: 'none'
                              }}
                            >
                              <span
                                style={{
                                  background: isDarkChat ? '#182229' : 'rgba(255, 255, 255, 0.92)',
                                  boxShadow: '0 1px 2px rgba(11, 20, 26, 0.10)',
                                  borderRadius: '8px',
                                  padding: '5px 14px',
                                  textAlign: 'center',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: '12px',
                                  fontWeight: 500,
                                  color: isDarkChat ? '#8696A0' : '#54656F',
                                  whiteSpace: 'nowrap'
                                }}
                              >
                                {group.dateLabel}
                              </span>
                            </div>

                            {group.messages.map((m, i) => {
                              const messageMatchingRules = matchedRulesList
                                .filter(item => item.matchingMessageIds.has(m.id))
                                .map(item => item.rule);
                              const isRuleApplied = messageMatchingRules.length > 0;
                              const meta = getFileMeta(m);
                              const hasInlineText = !meta.isMedia || Boolean(meta.captionText);
                              const tickColor = isDarkChat ? '#8696A0' : '#667781';

                              const metaBadge = (
                                <span
                                  className={hasInlineText ? 'wa-msg-meta' : 'wa-msg-meta-block'}
                                  style={{ color: tickColor }}
                                >
                                  {m.status === 'auto_reply' && (
                                    <span style={{
                                      fontSize: '10px',
                                      color: isDarkChat ? '#53BDEB' : '#0284C7',
                                      fontWeight: 600,
                                      background: isDarkChat ? '#133245' : '#E0F2FE',
                                      padding: '1px 5px',
                                      borderRadius: '4px',
                                      marginRight: '2px',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '2px'
                                    }}>
                                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
                                      </svg>
                                      Auto
                                    </span>
                                  )}
                                  <span>{formatMessageTime(m.timestamp)}</span>
                                  {Boolean(m.from_me) && (
                                    <span title="Sent / Delivered" style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}>
                                      <svg width="16" height="11" viewBox="0 0 18 12" fill="none">
                                        <path
                                          d="M1.5 6.4L4.7 9.6L11.2 2.4"
                                          stroke={tickColor}
                                          strokeWidth="1.65"
                                          strokeLinecap="round"
                                          strokeLinejoin="round"
                                        />
                                        <path
                                          d="M6.4 6.4L9.6 9.6L16.2 2.4"
                                          stroke={tickColor}
                                          strokeWidth="1.65"
                                          strokeLinecap="round"
                                          strokeLinejoin="round"
                                        />
                                      </svg>
                                    </span>
                                  )}
                                </span>
                              );

                              return (
                                <div
                                  key={m.id || `${group.dateKey}-${i}`}
                                  data-timestamp={m.timestamp}
                                  ref={el => { if (isRuleApplied || targetHighlightMsgId === m.id) matchedMsgRefsMap.current.set(m.id, el); }}
                                  style={{
                                    alignSelf: m.from_me ? 'flex-end' : 'flex-start',
                                    background: isDarkChat
                                      ? (m.from_me ? '#005C4B' : '#202C33')
                                      : (m.from_me ? '#D9FDD3' : '#ffffff'),
                                    padding: '7px 11px',
                                    borderRadius: m.from_me ? '14px 14px 4px 14px' : '14px 14px 14px 4px',
                                    maxWidth: '75%',
                                    minWidth: 0,
                                    wordBreak: 'break-word',
                                    overflowWrap: 'anywhere',
                                    whiteSpace: 'pre-wrap',
                                    boxShadow: isRuleApplied
                                      ? '0 1px 4px rgba(3, 105, 161, 0.25)'
                                      : (isDarkChat ? '0 1px 2px rgba(0,0,0,0.28)' : '0 1px 2px rgba(0,0,0,0.06)'),
                                    border: isRuleApplied ? '1.5px solid #38BDF8' : '1px solid transparent',
                                    fontSize: '13px',
                                    color: isDarkChat ? '#E9EDEF' : '#111b21',
                                    lineHeight: '1.42'
                                  }}
                                >
                                  {/* Sender name for group chats — hidden when the legacy rows carry no resolvable sender */}
                                  {isChatGroup && !m.from_me && m.sender && m.sender !== 'Me' && m.sender !== 'Group Member' && (
                                    <div style={{
                                      fontWeight: 700,
                                      fontSize: '11px',
                                      color: isDarkChat ? '#53BDEB' : '#0284C7',
                                      marginBottom: '2px'
                                    }}>
                                      {m.sender}
                                    </div>
                                  )}
                                  {meta.isMedia ? (
                                    <div>
                                      {meta.type === 'image' || meta.type === 'sticker' ? (
                                        <ImageMediaPreview message={m} meta={meta} apiBase={API_BASE} isDark={isDarkChat} />
                                      ) : (
                                        <DocumentMediaCard message={m} meta={meta} apiBase={API_BASE} isDark={isDarkChat} />
                                      )}
                                      {meta.captionText ? (
                                        <div className="wa-msg-bubble" style={{ marginTop: '4px' }}>
                                          {renderMessageContent(meta.captionText, allActiveKeywords, ownerInfo, m.mentions || [], isDarkChat, m.mention_targets || {}, handleOpenDirectFromMention)}
                                          {metaBadge}
                                        </div>
                                      ) : metaBadge}
                                    </div>
                                  ) : (
                                    <div className="wa-msg-bubble">
                                      {renderMessageContent(m.text, allActiveKeywords, ownerInfo, m.mentions || [], isDarkChat, m.mention_targets || {}, handleOpenDirectFromMention)}
                                      {metaBadge}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        ))
                      )}
                      <div ref={messagesEndRef} />
                      </>
                      )}
                    </div>

                    </div>

                    {/* Floating Scroll to Latest Messages Arrow Button */}
                    {showScrollBottomBtn && (
                      <button
                        type="button"
                        onClick={scrollToBottom}
                        aria-label="Scroll to latest messages"
                        title="Scroll to latest messages"
                        style={{
                          position: 'absolute',
                          bottom: '76px',
                          right: '24px',
                          width: '40px',
                          height: '40px',
                          borderRadius: '50%',
                          background: isDarkChat ? '#202C33' : '#FFFFFF',
                          color: isDarkChat ? '#AEBAC1' : '#54656F',
                          border: `1px solid ${isDarkChat ? '#2A3942' : 'rgba(0,0,0,0.08)'}`,
                          boxShadow: '0 3px 8px rgba(11, 20, 26, 0.18)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          cursor: 'pointer',
                          zIndex: 30,
                          transition: 'all 0.2s cubic-bezier(0.4, 0, 0.2, 1)',
                          outline: 'none'
                        }}
                        onMouseEnter={e => {
                          e.currentTarget.style.transform = 'scale(1.08)';
                          e.currentTarget.style.boxShadow = '0 4px 12px rgba(11, 20, 26, 0.26)';
                        }}
                        onMouseLeave={e => {
                          e.currentTarget.style.transform = 'scale(1)';
                          e.currentTarget.style.boxShadow = '0 3px 8px rgba(11, 20, 26, 0.18)';
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="6 9 12 15 18 9" />
                        </svg>
                      </button>
                    )}

                    {/* Live Message Input (floating with frosted blur fade below) */}
                    <div
                      style={{
                        position: 'absolute',
                        left: 0,
                        right: 0,
                        bottom: 0,
                        zIndex: 25,
                        display: 'flex',
                        gap: '8px',
                        padding: '14px 14px 14px 14px',
                        background: isDarkChat
                          ? 'linear-gradient(to top, rgba(11, 20, 26, 0.78) 55%, rgba(11, 20, 26, 0) 100%)'
                          : 'linear-gradient(to top, rgba(239, 234, 226, 0.78) 55%, rgba(239, 234, 226, 0) 100%)',
                        backdropFilter: 'blur(8px)',
                        WebkitBackdropFilter: 'blur(8px)'
                      }}
                    >
                      <input
                        className="in"
                        style={{
                          flex: 1,
                          background: isDarkChat ? 'rgba(32, 44, 51, 0.92)' : 'rgba(255, 255, 255, 0.94)',
                          color: isDarkChat ? '#E9EDEF' : '#0B1F1A',
                          borderColor: isDarkChat ? '#2A3942' : '#D3DFD9'
                        }}
                        placeholder={isChatGroup ? `Message in ${selectedChat.name || 'group'}...` : `Message ${selectedChat.name || ''}...`}
                        value={replyText}
                        onChange={e => setReplyText(e.target.value)}
                        onKeyDown={e => e.key === 'Enter' && handleSendMessage()}
                      />
                      <button className="btn" onClick={handleSendMessage}>Send</button>
                    </div>
                    </div>
                  </>
                ) : (
                  <div
                    className={`wa-chat-wallpaper${isDarkChat ? ' dark' : ''}`}
                    style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                  >
                    <div className="mut" style={{ textAlign: 'center', color: isDarkChat ? '#8696A0' : undefined }}>
                      Select a chat to read messages and send live replies.
                    </div>
                  </div>
                )}
              </div>

              {/* Right Sidebar: Rules Summary & Match Drilldown Panel */}
              <div
                className={`card${isDarkChat ? ' inbox-dark-sidebar' : ''}`}
                style={{
                  width: '252px',
                  minWidth: '252px',
                  maxWidth: '252px',
                  flexShrink: 0,
                  padding: '14px',
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                  background: isDarkChat ? '#111B21' : '#ffffff',
                  borderColor: isDarkChat ? '#222E35' : '#E1EBE5',
                  color: isDarkChat ? '#E9EDEF' : '#0B1F1A'
                }}
              >
                {selectedRuleForDrilldown ? (
                  /* DRILLDOWN VIEW: MATCHES ACROSS ALL CHATS */
                  <>
                    <div>
                      <button
                        type="button"
                        onClick={() => setSelectedRuleForDrilldown(null)}
                        style={{
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          color: isDarkChat ? '#53BDEB' : '#0284C7',
                          fontSize: '12px',
                          fontWeight: 600,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '4px',
                          padding: 0,
                          marginBottom: '8px'
                        }}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
                        <span>Back to all rules</span>
                      </button>

                      <div style={{ fontSize: '11px', color: isDarkChat ? '#8696A0' : '#64748B', marginBottom: '10px' }}>
                        Click any result to open chat &amp; highlight message
                      </div>
                    </div>

                    {/* Matches List */}
                    <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px', paddingRight: '6px' }}>
                      {isDrilldownLoading ? (
                        <div style={{ textAlign: 'center', padding: '40px 0', color: '#94A3B8', fontSize: '12px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px' }}>
                          <svg width="24" height="24" viewBox="0 0 50 50" style={{ animation: 'wa-spin 0.85s linear infinite' }}>
                            <circle cx="25" cy="25" r="20" fill="none" stroke="#25D366" strokeWidth="4.5" strokeDasharray="82 38" strokeLinecap="round"/>
                          </svg>
                          <span>Scanning messages across all chats...</span>
                        </div>
                      ) : drilldownMatches.length === 0 ? (
                        <div className="mut" style={{ textAlign: 'center', marginTop: '40px', fontSize: '12px', color: isDarkChat ? '#8696A0' : undefined }}>
                          No messages matched this rule across any chat.
                        </div>
                      ) : (
                        (() => {
                          const groupedMap = new Map<string, { chat_jid: string; latest: RuleMatchMessage; matches: RuleMatchMessage[] }>();
                          for (const item of drilldownMatches) {
                            const existing = groupedMap.get(item.chat_jid);
                            if (!existing) {
                              groupedMap.set(item.chat_jid, { chat_jid: item.chat_jid, latest: item, matches: [item] });
                            } else {
                              existing.matches.push(item);
                              if ((item.timestamp || 0) > (existing.latest.timestamp || 0)) {
                                existing.latest = item;
                              }
                            }
                          }
                          const groupedMatches = Array.from(groupedMap.values()).sort(
                            (a, b) => (b.latest.timestamp || 0) - (a.latest.timestamp || 0)
                          );

                          return groupedMatches.map(group => {
                            const m = group.latest;
                            const count = group.matches.length;
                            const isCurrentChat = selectedChatJid === m.chat_jid;
                            const isTarget = group.matches.some(item => targetHighlightMsgId === item.id);
                            return (
                              <div
                                key={group.chat_jid}
                                onClick={() => handleSelectRuleMatch(m, selectedRuleForDrilldown)}
                                style={{
                                  background: isDarkChat
                                    ? (isTarget ? '#133245' : (isCurrentChat ? '#0A332C' : '#202C33'))
                                    : (isTarget ? (m.chat_jid?.endsWith('@g.us') ? '#F0F9FF' : '#E9F5EF') : (isCurrentChat ? '#F0FDF4' : '#F8FAFC')),
                                  border: isDarkChat
                                    ? (isTarget ? '1px solid #38BDF8' : (isCurrentChat ? '1.5px solid #25D366' : '1px solid #2A3942'))
                                    : (isTarget ? (m.chat_jid?.endsWith('@g.us') ? '1px solid #BAE6FD' : '1px solid #C6E7D5') : (isCurrentChat ? '1.5px solid #22C55E' : '1px solid #E2E8F0')),
                                  borderRadius: '8px',
                                  padding: '9px 10px',
                                  cursor: 'pointer',
                                  transition: 'all 0.15s ease',
                                  display: 'flex',
                                  alignItems: 'flex-start',
                                  gap: '10px'
                                }}
                                onMouseEnter={e => {
                                  if (!isTarget) e.currentTarget.style.borderColor = isDarkChat ? '#3B4A54' : '#94A3B8';
                                }}
                                onMouseLeave={e => {
                                  if (isTarget) {
                                    e.currentTarget.style.borderColor = isDarkChat ? '#38BDF8' : (m.chat_jid?.endsWith('@g.us') ? '#BAE6FD' : '#C6E7D5');
                                  } else {
                                    e.currentTarget.style.borderColor = isDarkChat
                                      ? (isCurrentChat ? '#25D366' : '#2A3942')
                                      : (isCurrentChat ? '#22C55E' : '#E2E8F0');
                                  }
                                }}
                              >
                                <Avatar
                                  jid={m.chat_jid}
                                  initials={getInitials(m.chat_name || 'W')}
                                  isGroup={Boolean(m.chat_jid?.endsWith('@g.us'))}
                                  version={m.avatar_ver}
                                  size={34}
                                />
                                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' }}>
                                    <span style={{ fontWeight: 600, fontSize: '12px', color: isDarkChat ? '#E9EDEF' : '#0F172A', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={m.chat_name}>
                                      {m.chat_name}
                                    </span>
                                    <span style={{ fontSize: '10px', color: isDarkChat ? '#8696A0' : '#94A3B8', flexShrink: 0 }}>
                                      {formatChatListTime(m.timestamp)}
                                    </span>
                                  </div>

                                  {m.sender && m.sender !== 'Me' && m.sender !== 'Group Member' && m.chat_jid.endsWith('@g.us') && (
                                    <div style={{ fontSize: '10px', color: isDarkChat ? '#53BDEB' : '#0284C7', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                        <circle cx="12" cy="8" r="4" />
                                        <path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1" />
                                      </svg>
                                      {m.sender}
                                    </div>
                                  )}

                                  <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: '6px' }}>
                                    <div style={{ flex: 1, minWidth: 0, fontSize: '11px', color: isDarkChat ? '#AEBAC1' : '#475569', lineHeight: '1.4', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
                                      {highlightKeyword(m.text || '', selectedRuleForDrilldown.keyword || '')}
                                    </div>
                                    <span
                                      style={{
                                        background: '#25D366',
                                        color: '#FFFFFF',
                                        borderRadius: '10px',
                                        minWidth: '18px',
                                        height: '18px',
                                        padding: '0 5px',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        fontSize: '10px',
                                        fontWeight: 700,
                                        flexShrink: 0
                                      }}
                                      title={`${count} matched ${count === 1 ? 'message' : 'messages'} in this chat`}
                                    >
                                      {count}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            );
                          });
                        })()
                      )}
                    </div>
                  </>
                ) : (
                  /* SUMMARY VIEW: ALL RULES SUMMARY */
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: '14px', display: 'flex', alignItems: 'center', gap: '6px', color: isDarkChat ? '#E9EDEF' : undefined }}>
                          <span>Applied rules</span>
                          {rules.length > 0 && (
                            <span style={{
                              background: isDarkChat ? '#0A332C' : '#DCFCE7',
                              color: isDarkChat ? '#25D366' : '#15803D',
                              fontSize: '11px',
                              fontWeight: 700,
                              borderRadius: '12px',
                              padding: '1px 7px'
                            }}>
                              {rules.length}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: '11px', color: isDarkChat ? '#8696A0' : '#64748B', marginTop: '1px' }}>
                          Click a rule to view matches in all chats
                        </div>
                      </div>
                      {filterRuleId && (
                        <button
                          type="button"
                          onClick={() => {
                            setFilterRuleId(null);
                            setTargetHighlightMsgId(null);
                          }}
                          style={{
                            background: isDarkChat ? '#133245' : '#EFF6FF',
                            border: `1px solid ${isDarkChat ? '#1E4E68' : '#BFDBFE'}`,
                            borderRadius: '4px',
                            fontSize: '11px',
                            color: isDarkChat ? '#53BDEB' : '#1D4ED8',
                            fontWeight: 600,
                            cursor: 'pointer',
                            padding: '2px 8px'
                          }}
                        >
                          Clear
                        </button>
                      )}
                    </div>

                    <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '10px', overflowY: 'auto', flex: 1, paddingRight: '6px' }}>
                      {rules.length > 0 ? (
                        rules.map((rule) => {
                          const summary = ruleSummaries.find(s => s.rule.id === rule.id);
                          const totalMatches = summary ? summary.total_matches : 0;
                          const totalChats = summary ? summary.total_chats : 0;
                          const thisChatMatchItem = matchedRulesList.find(item => item.rule.id === rule.id);
                          const thisChatCount = thisChatMatchItem ? thisChatMatchItem.count : 0;
                          const isFilteringThisChat = filterRuleId === rule.id;
                          const keywordCount = rule.keyword ? rule.keyword.split(',').map(w => w.trim()).filter(Boolean).length : 0;

                          return (
                            <div
                              key={rule.id}
                              style={{
                                background: isDarkChat
                                  ? (isFilteringThisChat ? '#0A332C' : '#202C33')
                                  : (isFilteringThisChat ? '#F0FDF4' : '#F8FAFC'),
                                border: isDarkChat
                                  ? (isFilteringThisChat ? '1.5px solid #25D366' : '1px solid #2A3942')
                                  : (isFilteringThisChat ? '1.5px solid #22C55E' : '1px solid #E2E8F0'),
                                borderRadius: '8px',
                                padding: '10px 12px',
                                transition: 'all 0.15s ease'
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                                <div style={{ fontWeight: 600, fontSize: '13px', color: isDarkChat ? '#E9EDEF' : '#0F172A', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={rule.name}>
                                  {rule.name}
                                </div>
                                <span style={{
                                  fontSize: '10px',
                                  fontWeight: 700,
                                  padding: '2px 7px',
                                  borderRadius: '10px',
                                  background: isDarkChat
                                    ? (totalMatches > 0 ? '#0A332C' : '#2A3942')
                                    : (totalMatches > 0 ? '#DCFCE7' : '#F1F5F9'),
                                  color: isDarkChat
                                    ? (totalMatches > 0 ? '#25D366' : '#AEBAC1')
                                    : (totalMatches > 0 ? '#166534' : '#64748B'),
                                  flexShrink: 0
                                }}>
                                  {totalMatches} {totalMatches === 1 ? 'msg' : 'msgs'}
                                </span>
                              </div>

                              {/* Cross-chat summary count */}
                              <div style={{ fontSize: '10px', color: isDarkChat ? '#8696A0' : '#64748B', marginTop: '3px' }}>
                                {totalMatches > 0 ? `Found in ${totalChats} chat${totalChats !== 1 ? 's' : ''}` : 'No matches yet'}
                              </div>

                              {/* Keyword tags preview */}
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '6px' }}>
                                {keywordCount > 0 && (
                                  <span style={{
                                    fontSize: '10px',
                                    background: isDarkChat ? '#2A3942' : '#F1F5F9',
                                    color: isDarkChat ? '#D1D7DB' : '#475569',
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    fontWeight: 500,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '3px'
                                  }}>
                                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                      <path d="M20.59 13.41 13.4 20.6a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z" />
                                      <circle cx="7" cy="7" r="0.5" fill="currentColor" />
                                    </svg>
                                    {rule.keyword.split(',').slice(0, 2).map(w => w.trim()).join(', ')}{keywordCount > 2 ? ` +${keywordCount - 2}` : ''}
                                  </span>
                                )}
                                {rule.mention && rule.mention !== 'none' && (
                                  <span style={{
                                    fontSize: '10px',
                                    background: isDarkChat ? '#133245' : '#E0F2FE',
                                    color: isDarkChat ? '#53BDEB' : '#0369A1',
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    fontWeight: 600
                                  }}>
                                    {rule.mention === 'all' ? '@All' : rule.mention === 'owner' ? `@${ownerInfo.name}` : '@Anyone'}
                                  </span>
                                )}
                                {thisChatCount > 0 && (
                                  <span style={{
                                    fontSize: '10px',
                                    background: isDarkChat ? '#0A332C' : '#DCFCE7',
                                    color: isDarkChat ? '#25D366' : '#166534',
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    fontWeight: 700,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '3px'
                                  }}>
                                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                                      <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
                                    </svg>
                                    {thisChatCount} in this chat
                                  </span>
                                )}
                              </div>

                              {/* Action buttons */}
                              <div style={{ marginTop: '9px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <button
                                  type="button"
                                  onClick={() => openRuleDrilldown(rule)}
                                  style={{
                                    flex: 1,
                                    background: isDarkChat ? '#182229' : '#FFFFFF',
                                    color: isDarkChat ? '#53BDEB' : '#0284C7',
                                    border: `1px solid ${isDarkChat ? '#2A3942' : '#BAE6FD'}`,
                                    borderRadius: '5px',
                                    padding: '4px 8px',
                                    fontSize: '11px',
                                    fontWeight: 600,
                                    cursor: 'pointer',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    gap: '4px'
                                  }}
                                >
                                  <span>View matches →</span>
                                </button>

                                {thisChatCount > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const nextRuleId = isFilteringThisChat ? null : rule.id;
                                      setFilterRuleId(nextRuleId);
                                      setTargetHighlightMsgId(null);
                                      setFilterMatchIdx(0);
                                    }}
                                    style={{
                                      background: isFilteringThisChat ? '#22C55E' : (isDarkChat ? '#0A332C' : '#F0FDF4'),
                                      color: isFilteringThisChat ? '#FFFFFF' : (isDarkChat ? '#25D366' : '#15803D'),
                                      border: `1px solid ${isDarkChat ? '#15803D' : '#86EFAC'}`,
                                      borderRadius: '5px',
                                      padding: '4px 8px',
                                      fontSize: '11px',
                                      fontWeight: 600,
                                      cursor: 'pointer',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '4px'
                                    }}
                                    title="Filter and highlight matches in currently open chat"
                                  >
                                    {isFilteringThisChat ? (
                                      <>
                                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                                          <polyline points="20 6 9 17 4 12" />
                                        </svg>
                                        Showing
                                      </>
                                    ) : 'In this chat'}
                                  </button>
                                )}

                              </div>
                            </div>
                          );
                        })
                      ) : (
                        <div className="mut" style={{ marginTop: '24px', textAlign: 'center', fontSize: '12px', lineHeight: '1.5', color: isDarkChat ? '#8696A0' : undefined }}>
                          No automation rules defined yet.
                          <div style={{ marginTop: '6px', fontSize: '11px', color: isDarkChat ? '#667781' : '#94A3B8' }}>
                            Create rules in the Automations tab to scan for keywords and mentions across chats.
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                )}

                {isChatGroup && (
                  <div style={{
                    marginTop: '12px',
                    background: isDarkChat ? '#133245' : '#F0F9FF',
                    border: `1px solid ${isDarkChat ? '#1E4E68' : '#BAE6FD'}`,
                    borderRadius: '7px',
                    padding: '7px 10px',
                    fontSize: '10px',
                    color: isDarkChat ? '#53BDEB' : '#0369A1',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                      <circle cx="9" cy="7" r="4"/>
                      <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
                      <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
                    </svg>
                    <span>Group conversation · Scope filters applied</span>
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {/* ==================== ALERTS TAB ==================== */}
        {tab === 'alerts' && (
          <>
            <div className="header-row">
              <div>
                <h1 className="h1">Alerts &amp; Watched People</h1>
                <div className="mut">Alerts for watched contacts and group threads left unanswered for more than 2 hours</div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="pill pill-disconnected">{alertCounts.pending} Pending</span>
                <span className="pill pill-connected">{alertCounts.replied} Replied</span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={isScanningAlerts}
                  onClick={handleScanAlerts}
                >
                  {isScanningAlerts ? 'Scanning...' : 'Scan Recent History'}
                </button>
              </div>
            </div>

            <div className="row" style={{ flex: 1, minHeight: 0 }}>
              {/* Left Column: Watched People Setup */}
              <div className="card" style={{ width: '340px', flexShrink: 0, display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px', overflowY: 'auto' }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: '15px' }}>Watched People</div>
                  <div className="mut" style={{ fontSize: '11px', marginTop: '2px' }}>
                    Alerts fire whenever these people send a message in any group chat.
                  </div>
                </div>

                {contactSuggestions.length > 0 && (
                  <div>
                    <div className="k">QUICK PICK CONTACT</div>
                    <CustomSelect
                      value={selectedContactOption}
                      onChange={(val) => {
                        setSelectedContactOption(val);
                        const c = contactSuggestions.find(item => (item.jid || item.phone || item.name) === val);
                        if (c) {
                          setWatchName(c.name);
                          setWatchPhone(c.phone);
                          setShowWatchFields(true);
                        }
                      }}
                      marginTop="4px"
                      height={34}
                      searchable
                      searchPlaceholder="Type contact name..."
                      searchMatchMode="prefix"
                      menuMaxHeight={360}
                      options={[
                        { value: '', label: 'Select a synced contact (optional)...' },
                        ...contactSuggestions.map(c => ({
                          value: c.jid || c.phone || c.name,
                          label: c.phone ? `${c.name} (${formatPhoneNumber(c.phone)})` : c.name,
                          searchText: c.name,
                          optionContent: (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '9px', flex: 1, minWidth: 0 }}>
                              <Avatar
                                jid={c.jid}
                                initials={c.name.slice(0, 1).toUpperCase()}
                                forceLoad
                                size={34}
                              />
                              <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, lineHeight: 1.3 }}>
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>
                                  {c.name}
                                </span>
                                {c.phone && (
                                  <span className="mut" style={{ fontSize: '11px' }}>
                                    {formatPhoneNumber(c.phone)}
                                  </span>
                                )}
                              </div>
                            </div>
                          )
                        }))
                      ]}
                    />
                  </div>
                )}

                {!showWatchFields ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setSelectedContactOption('');
                      setWatchName('');
                      setWatchPhone('');
                      setShowWatchFields(true);
                    }}
                  >
                    + Add Manually
                  </button>
                ) : (
                  <>
                    <div>
                      <div className="k">PERSON NAME</div>
                      <input
                        className="in"
                        style={{ width: '100%', height: '34px', marginTop: '3px' }}
                        placeholder="e.g. Client Lead / Manager"
                        value={watchName}
                        onChange={e => setWatchName(e.target.value)}
                      />
                    </div>

                    <div>
                      <div className="k">PHONE NUMBER</div>
                      <input
                        className="in"
                        style={{ width: '100%', height: '34px', marginTop: '3px' }}
                        placeholder="e.g. +91 98765 43210"
                        value={watchPhone}
                        onChange={e => setWatchPhone(e.target.value)}
                        onKeyDown={e => e.key === 'Enter' && handleAddWatchedPerson()}
                      />
                    </div>

                    <button type="button" className="btn" onClick={handleAddWatchedPerson}>
                      + Watch Person
                    </button>
                  </>
                )}

                <div style={{ borderTop: '1px solid #EDF2EF', paddingTop: '10px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <div className="k">ACTIVE WATCHLIST ({watchedPeople.length})</div>
                  {watchedPeople.length === 0 ? (
                    <div className="mut" style={{ fontSize: '12px' }}>
                      No watched people added yet.
                    </div>
                  ) : (
                    watchedPeople.map(wp => {
                      const avatarJid = wp.jid || (wp.phone ? `${wp.phone}@s.whatsapp.net` : (wp.lid ? `${wp.lid}@lid` : undefined));
                      return (
                        <div
                          key={wp.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '10px',
                            padding: '9px 12px',
                            borderRadius: '12px',
                            border: '1px solid #E1EBE5',
                            background: '#F8FBF9'
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: 1, minWidth: 0 }}>
                            <Avatar
                              jid={avatarJid}
                              initials={getInitials(wp.name || 'W')}
                              forceLoad
                              size={34}
                            />
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div style={{ fontWeight: 600, fontSize: '13px', color: '#0B1F1A', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {wp.name}
                              </div>
                              {wp.phone && (
                                <div className="mut" style={{ fontSize: '11px' }}>
                                  {formatPhoneNumber(wp.phone)}
                                </div>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="btn-danger"
                            style={{ height: '28px', padding: '0 10px', fontSize: '11px', flexShrink: 0 }}
                            onClick={() => handleRemoveWatchedPerson(wp.id)}
                          >
                            Remove
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Right Column: Group Alerts & Reply Status */}
              <div className="card" style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px', overflow: 'hidden' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                  <div style={{ fontWeight: 700, fontSize: '15px' }}>Group Message Alerts</div>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {(
                      [
                        { id: 'all' as const, label: `All (${alertCounts.total})` },
                        { id: 'pending' as const, label: `Pending (${alertCounts.pending})` },
                        { id: 'unanswered_2h' as const, label: `Unanswered > 2h (${alertCounts.unansweredPending ?? alerts.filter(a => a.alert_type === 'unanswered_2h' && a.status === 'pending').length})` },
                        { id: 'watched_person' as const, label: `Watched (${alertCounts.watchedPending ?? alerts.filter(a => a.alert_type !== 'unanswered_2h' && a.status === 'pending').length})` },
                        { id: 'replied' as const, label: `Replied (${alertCounts.replied})` }
                      ] as const
                    ).map(pill => (
                      <button
                        key={pill.id}
                        type="button"
                        className={`pill ${alertFilter === pill.id ? 'pill-connected' : 'pill-connecting'}`}
                        style={{ border: 'none', cursor: 'pointer' }}
                        onClick={() => setAlertFilter(pill.id)}
                      >
                        {pill.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '10px', paddingRight: '4px' }}>
                  {(() => {
                    const visibleAlerts = alerts.filter(a => {
                      if (alertFilter === 'all') return true;
                      if (alertFilter === 'pending') return a.status === 'pending';
                      if (alertFilter === 'replied') return a.status === 'replied';
                      if (alertFilter === 'unanswered_2h') return a.alert_type === 'unanswered_2h';
                      if (alertFilter === 'watched_person') return a.alert_type !== 'unanswered_2h';
                      return true;
                    });
                    if (visibleAlerts.length === 0) {
                      return (
                        <div className="mut" style={{ textAlign: 'center', marginTop: '60px', fontSize: '13px' }}>
                          No alerts match this filter yet. Click &quot;Scan Recent History&quot; to check recent groups or add a watched person on the left.
                        </div>
                      );
                    }
                    return visibleAlerts.map(a => {
                      const isReplied = a.status === 'replied';
                      const isUnanswered2h = a.alert_type === 'unanswered_2h';
                      const waitMs = Math.max(0, Date.now() - (a.message_timestamp || Date.now()));
                      const waitHours = Math.floor(waitMs / 3600000);
                      const waitMins = Math.floor((waitMs % 3600000) / 60000);
                      const waitLabel = waitHours >= 24
                        ? `${Math.floor(waitHours / 24)}d ${waitHours % 24}h waiting`
                        : `${waitHours}h ${waitMins}m waiting`;
                      const replyMethodLabel = a.reply_type === 'quoted'
                        ? 'Tagged / Quoted reply'
                        : a.reply_type === 'mention'
                          ? '@Mention reply'
                          : a.reply_type === 'manual'
                            ? 'Admin reply'
                            : 'Reply in thread';

                      return (
                        <div
                          key={a.id}
                          style={{
                            border: isReplied ? '1px solid #D1FAE5' : (isUnanswered2h ? '1px solid #FDE68A' : '1px solid #FECACA'),
                            background: isReplied ? '#F9FEFB' : (isUnanswered2h ? '#FFFDF5' : '#FFFBFB'),
                            borderRadius: '14px',
                            padding: '13px 15px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '8px'
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 700, fontSize: '13px', color: '#0B1F1A' }}>
                                {a.chat_name || a.chat_jid}
                              </span>
                              {isUnanswered2h ? (
                                <span style={{ fontSize: '11px', fontWeight: 600, background: '#FEF3C7', color: '#92400E', padding: '2px 8px', borderRadius: '9999px' }}>
                                  Unanswered &gt; 2h {!isReplied ? `· ${waitLabel}` : ''}
                                </span>
                              ) : (
                                <span style={{ fontSize: '11px', fontWeight: 600, background: '#E0F2FE', color: '#0369A1', padding: '2px 8px', borderRadius: '9999px' }}>
                                  Watched: {a.watched_person_name || a.sender_name}
                                </span>
                              )}
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <span className={`pill ${isReplied ? 'pill-connected' : 'pill-disconnected'}`}>
                                {isReplied ? `Replied · ${replyMethodLabel}` : 'Pending Reply'}
                              </span>
                              <span className="mut" style={{ fontSize: '11px' }}>
                                {formatChatListTime(a.message_timestamp)}
                              </span>
                            </div>
                          </div>

                          <div style={{ fontSize: '13px', color: '#1E293B', background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: '10px', padding: '8px 11px' }}>
                            <span style={{ fontWeight: 600, color: '#0284C7' }}>{a.sender_name || a.watched_person_name || 'Member'}: </span>
                            <span>{a.message_text || '(Media / Attachment)'}</span>
                          </div>

                          {isReplied && (
                            <div style={{ fontSize: '12px', color: '#065F46', background: '#ECFDF5', border: '1px solid #A7F3D0', borderRadius: '10px', padding: '7px 11px' }}>
                              <b>{a.reply_sender || 'Reply'}:</b> {a.reply_text || '(Media / Attachment)'}{' '}
                              {a.replied_at ? <span style={{ color: '#047857', fontSize: '11px' }}>· {formatChatListTime(a.replied_at)}</span> : null}
                            </div>
                          )}

                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ height: '30px', padding: '0 12px', fontSize: '11px' }}
                              onClick={() => {
                                setTab('inbox');
                                handleSelectChat(a.chat_jid, a.message_id);
                              }}
                            >
                              Open in Inbox
                            </button>
                            <button
                              type="button"
                              className="btn"
                              style={{ height: '30px', padding: '0 12px', fontSize: '11px' }}
                              onClick={() => {
                                setAlertReplyTargetId(prev => prev === a.id ? null : a.id);
                                setAlertReplyText('');
                              }}
                            >
                              {alertReplyTargetId === a.id ? 'Cancel Reply' : 'Reply (Quote)'}
                            </button>
                          </div>

                          {alertReplyTargetId === a.id && (
                            <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
                              <input
                                className="in"
                                style={{ flex: 1, height: '34px' }}
                                placeholder={`Reply in ${a.chat_name || 'group'} (quotes this message)...`}
                                value={alertReplyText}
                                onChange={e => setAlertReplyText(e.target.value)}
                                onKeyDown={e => e.key === 'Enter' && handleSendAlertReply(a)}
                              />
                              <button
                                type="button"
                                className="btn"
                                style={{ height: '34px' }}
                                disabled={isSendingAlertReply}
                                onClick={() => handleSendAlertReply(a)}
                              >
                                {isSendingAlertReply ? 'Sending...' : 'Send Reply'}
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>
            </div>
          </>
        )}

        {/* ==================== AUTOMATIONS TAB ==================== */}
        {tab === 'automations' && (
          <>
            <div className="header-row">
              <div>
                <h1 className="h1">Automations</h1>
                <div className="mut">Define keyword &amp; mention rules to filter, highlight, and manage WhatsApp messages</div>
              </div>
              <button className="btn" onClick={() => { setRuleName(''); setRuleKeyword(''); setRuleMention('none'); }}>+ New rule</button>
            </div>

            <div className="row" style={{ flex: 1 }}>
              {/* Rules List */}
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '10px', overflowY: 'auto' }}>
                {rules.length === 0 ? (
                  <div className="card" style={{ padding: '40px 20px', textAlign: 'center' }}>
                    <div className="mut">No rules created yet. Create a rule using the builder on the right!</div>
                  </div>
                ) : (
                  rules.map(rule => (
                    <div className="card" key={rule.id} style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '14px 16px' }}>
                      <div className="av">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
                        </svg>
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: '14px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span>{rule.name}</span>
                          <span style={{
                            fontSize: '10px',
                            fontWeight: 600,
                            padding: '1px 6px',
                            borderRadius: '4px',
                            background: rule.enabled === 1 ? '#E9F5EF' : '#F1F5F9',
                            color: rule.enabled === 1 ? '#0D8A41' : '#64748B'
                          }}>
                            {rule.enabled === 1 ? 'Active' : 'Paused'}
                          </span>
                        </div>
                        {rule.keyword ? (
                          <div className="mut" style={{ fontSize: '12px', marginTop: '2px' }}>
                            Keywords: <b>{rule.keyword}</b>
                          </div>
                        ) : null}
                        {rule.mention && rule.mention !== 'none' ? (
                          <div style={{ fontSize: '12px', color: '#0284C7', marginTop: '2px', fontWeight: 500 }}>
                            Mentions: <b>{
                              rule.mention === 'all' ? '@all / @everyone' :
                              rule.mention === 'owner' ? `@${ownerInfo.name} (Account Owner)` :
                              'Any person (@...)'
                            }</b>
                          </div>
                        ) : null}
                        <div className="mut" style={{ fontSize: '11px', color: '#94A3B8', marginTop: '2px' }}>
                          Scope: {rule.condition} · Action: {rule.action}
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <label className="switch" title={rule.enabled === 1 ? 'Pause rule' : 'Activate rule'}>
                          <input
                            type="checkbox"
                            checked={rule.enabled === 1}
                            onChange={() => handleToggleRule(rule.id, rule.enabled)}
                          />
                          <span className="slider" />
                        </label>

                        {/* Edit Rule Button */}
                        <button
                          type="button"
                          onClick={() => openEditRuleModal(rule)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            width: '32px',
                            height: '32px',
                            borderRadius: '8px',
                            border: '1px solid rgba(2, 132, 199, 0.25)',
                            background: 'rgba(2, 132, 199, 0.08)',
                            color: '#0284C7',
                            cursor: 'pointer',
                            transition: 'all 0.15s ease',
                            flexShrink: 0
                          }}
                          title={`Edit rule "${rule.name}"`}
                        >
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                          </svg>
                        </button>

                        {/* Delete Rule Button */}
                        <button
                          type="button"
                          onClick={() => handleDeleteRule(rule.id, rule.name)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            width: '32px',
                            height: '32px',
                            borderRadius: '8px',
                            border: '1px solid rgba(239, 68, 68, 0.25)',
                            background: 'rgba(239, 68, 68, 0.08)',
                            color: '#EF4444',
                            cursor: 'pointer',
                            transition: 'all 0.15s ease',
                            flexShrink: 0
                          }}
                          title={`Delete rule "${rule.name}"`}
                        >
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <polyline points="3 6 5 6 21 6" />
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                            <line x1="10" y1="11" x2="10" y2="17" />
                            <line x1="14" y1="11" x2="14" y2="17" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Rule Builder Panel */}
              <div className="card" style={{ flex: 1.2, display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ fontWeight: 700, fontSize: '15px' }}>Rule builder</div>
                  <span style={{
                    fontSize: '11px',
                    color: '#475569',
                    background: '#F1F5F9',
                    padding: '2px 8px',
                    borderRadius: '4px'
                  }}>
                    Owner: <b>{ownerInfo.name}</b>
                  </span>
                </div>

                <div>
                  <div className="k">RULE NAME</div>
                  <input
                    className="in"
                    style={{ width: '100%', marginTop: '3px' }}
                    placeholder="e.g. Birthday wishes or Urgent mentions"
                    value={ruleName}
                    onChange={e => setRuleName(e.target.value)}
                  />
                </div>

                <div className="blk" style={{ padding: '11px 14px' }}>
                  <div className="k">IF MESSAGE CONTAINS KEYWORDS</div>
                  <span style={{ fontSize: '11px', color: '#64748B' }}>Keywords (comma-separated, optional if mention is selected):</span>
                  <input
                    className="in"
                    style={{ width: '100%', marginTop: '4px', height: '34px' }}
                    placeholder="e.g. price, cost, rate or birthday, wishes"
                    value={ruleKeyword}
                    onChange={e => setRuleKeyword(e.target.value)}
                  />
                </div>

                {/* Mention filter option */}
                <div className="blk" style={{ padding: '11px 14px' }}>
                  <div className="k">AND / OR MENTIONS PERSON</div>
                  <span style={{ fontSize: '11px', color: '#64748B' }}>Match WhatsApp @mentions:</span>
                  <CustomSelect
                    value={ruleMention}
                    onChange={setRuleMention}
                    marginTop="4px"
                    height={34}
                    options={[
                      { value: 'none', label: 'No mention filter (Any message)' },
                      { value: 'all', label: 'Mentions @all / @everyone' },
                      { value: 'owner', label: `Mentions Owner (${ownerInfo.name})` },
                      { value: 'anyone', label: 'Mentions any person (@...)' }
                    ]}
                  />
                </div>

                <div className="blk" style={{ padding: '11px 14px' }}>
                  <div className="k">AND CHAT SCOPE</div>
                  <CustomSelect
                    value={ruleCondition}
                    onChange={setRuleCondition}
                    marginTop="4px"
                    height={34}
                    options={[
                      { value: 'All chats', label: 'All chats (including groups)' },
                      { value: 'Chat is not a group', label: 'Chat is not a group (Direct only)' },
                      { value: 'Group chats only', label: 'Group chats only' }
                    ]}
                  />
                </div>

                <div className="blk" style={{ padding: '11px 14px' }}>
                  <div className="k">THEN ACTION</div>
                  <span style={{ fontSize: '11px', color: '#64748B' }}>Rule behavior when reading messages:</span>
                  <CustomSelect
                    value={ruleAction}
                    onChange={setRuleAction}
                    marginTop="4px"
                    height={34}
                    options={[
                      { value: 'Filter & Highlight', label: 'Filter & Highlight in Inbox' },
                      { value: 'Flag message', label: 'Flag message with badge' },
                      { value: 'Auto-reply', label: 'Send auto-reply template (Optional)' }
                    ]}
                  />

                  {ruleAction === 'Auto-reply' && (
                    <div style={{ marginTop: '8px' }}>
                      <span style={{ fontSize: '11px', color: '#64748B' }}>Auto-reply template text:</span>
                      <textarea
                        className="in"
                        style={{ width: '100%', marginTop: '4px', height: '54px', padding: '6px 10px', resize: 'none' }}
                        value={ruleTemplate}
                        onChange={e => setRuleTemplate(e.target.value)}
                      />
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' }}>
                        <span className="mut" style={{ fontSize: '11px' }}>Delay seconds:</span>
                        <input
                          type="number"
                          className="in"
                          style={{ width: '64px', height: '30px', textAlign: 'center' }}
                          value={ruleDelay}
                          onChange={e => setRuleDelay(Number(e.target.value))}
                        />
                      </div>
                    </div>
                  )}
                </div>

                <div style={{ marginTop: 'auto', display: 'flex', gap: '10px' }}>
                  <button className="btn" onClick={handleSaveRule}>Save rule</button>
                </div>
              </div>
            </div>
          </>
        )}

        {/* ==================== SEARCH TAB ==================== */}
        {tab === 'audit' && (
          <>
            <div className="header-row">
              <div>
                <h1 className="h1">Audit Log</h1>
                <div className="mut">Logged alerts raised, alert resolutions, and manual replies sent from the dashboard</div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => fetchAuditLogs()}
                >
                  Refresh
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    const headers = ['Timestamp', 'Event Type', 'Group / Chat', 'Actor', 'Target', 'Summary', 'Details', 'Message ID'];
                    const esc = (v: string | number | null | undefined) => `"${String(v ?? '').replace(/"/g, '""')}"`;
                    const lines = [
                      headers.join(','),
                      ...auditLogs.map(item => [
                        new Date(item.created_at).toISOString(),
                        item.event_type,
                        item.chat_name || item.chat_jid || '',
                        item.actor || '',
                        item.target_person || '',
                        item.summary || '',
                        item.details || '',
                        item.message_id || ''
                      ].map(esc).join(','))
                    ];
                    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `whatsapp-audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                >
                  Export CSV
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', gap: '7px', flexWrap: 'wrap' }}>
                {(
                  [
                    { id: 'all' as const, label: `All (${auditCounts.total})` },
                    { id: 'manual_reply_sent' as const, label: `Manual Replies (${auditCounts.manualReplies})` },
                    { id: 'alert_created' as const, label: `Alerts Raised (${auditCounts.alertsCreated})` },
                    { id: 'alert_replied' as const, label: `Alerts Replied (${auditCounts.alertsReplied})` }
                  ] as const
                ).map(pill => (
                  <button
                    key={pill.id}
                    type="button"
                    className={`pill ${auditTypeFilter === pill.id ? 'pill-connected' : 'pill-connecting'}`}
                    style={{ border: 'none', cursor: 'pointer' }}
                    onClick={() => setAuditTypeFilter(pill.id)}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>
              <div style={{ width: '250px' }}>
                <CustomSelect
                  value={auditChatFilter}
                  onChange={val => setAuditChatFilter(val)}
                  height={34}
                  searchable
                  searchPlaceholder="Search group or chat..."
                  menuMaxHeight={320}
                  options={[
                    { value: '', label: 'All groups & chats' },
                    ...chats
                      .slice()
                      .sort((a, b) => (a.name || a.jid).localeCompare(b.name || b.jid, undefined, { sensitivity: 'base' }))
                      .map(c => ({ value: c.jid, label: c.name || c.jid }))
                  ]}
                />
              </div>
            </div>

            <div className="card" style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {auditLogs.length === 0 ? (
                <div className="mut" style={{ textAlign: 'center', marginTop: '60px' }}>
                  No audit events recorded for this filter yet.
                </div>
              ) : (
                auditLogs.map(entry => {
                  const badge =
                    entry.event_type === 'manual_reply_sent'
                      ? { label: 'Manual Reply', bg: '#DCFCE7', color: '#166534' }
                      : entry.event_type === 'alert_created'
                        ? { label: 'Alert Raised', bg: '#FEE2E2', color: '#991B1B' }
                        : entry.event_type === 'alert_replied'
                          ? { label: 'Alert Replied', bg: '#E0F2FE', color: '#075985' }
                          : { label: 'Auto Reply', bg: '#F1F5F9', color: '#475569' };

                  return (
                    <div
                      key={entry.id}
                      style={{
                        border: '1px solid #E2EBE5',
                        borderRadius: '12px',
                        padding: '10px 14px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '12px',
                        background: '#FFFFFF'
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span style={{ fontSize: '10px', fontWeight: 700, padding: '2px 8px', borderRadius: '9999px', background: badge.bg, color: badge.color }}>
                            {badge.label}
                          </span>
                          <span style={{ fontWeight: 700, fontSize: '13px', color: '#0B1F1A' }}>
                            {entry.chat_name || entry.chat_jid || 'Workspace'}
                          </span>
                          {entry.actor && (
                            <span className="mut" style={{ fontSize: '11px' }}>
                              by <b>{entry.actor}</b>
                            </span>
                          )}
                          {entry.target_person && (
                            <span style={{ fontSize: '11px', color: '#0369A1', fontWeight: 600 }}>
                              · {entry.target_person}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: '12px', color: '#334155', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                          {entry.summary || entry.details || '—'}
                        </div>
                        {entry.details && entry.summary && (
                          <div className="mut" style={{ fontSize: '11px' }}>
                            {entry.details}
                          </div>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                        <span className="mut" style={{ fontSize: '11px' }}>
                          {new Date(entry.created_at).toLocaleString([], { day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit' })}
                        </span>
                        {entry.chat_jid && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ height: '28px', padding: '0 10px', fontSize: '11px' }}
                            onClick={() => {
                              handleSelectChat(entry.chat_jid!, entry.message_id || undefined);
                              setTab('inbox');
                            }}
                          >
                            Open
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}

        {tab === 'search' && (
          <>
            <div className="header-row">
              <div>
                <h1 className="h1">Search &amp; History Filters</h1>
                <div className="mut">Filter synced messages by keyword, type, group, sender, and date range</div>
              </div>
              {(searchQuery || searchType !== 'all' || searchChatJid || searchSender || searchDateFrom || searchDateTo || searchFilter !== 'all') && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setSearchQuery('');
                    setSearchFilter('all');
                    setSearchType('all');
                    setSearchChatJid('');
                    setSearchSender('');
                    setSearchDateFrom('');
                    setSearchDateTo('');
                    setSearchResults([]);
                  }}
                >
                  Reset Filters
                </button>
              )}
            </div>

            <div style={{ display: 'flex', gap: '10px' }}>
              <input
                className="in"
                style={{ flex: 1 }}
                placeholder="Type keyword or filename to search (or use filters below)..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: '8px', alignItems: 'center' }}>
              <CustomSelect
                value={searchType}
                onChange={val => setSearchType(val as typeof searchType)}
                height={34}
                options={[
                  { value: 'all', label: 'Type: All messages' },
                  { value: 'text', label: 'Text only' },
                  { value: 'document', label: 'Documents / PDFs' },
                  { value: 'image', label: 'Images / Photos' },
                  { value: 'video', label: 'Videos / GIFs' },
                  { value: 'audio', label: 'Audio / Voice' },
                  { value: 'sticker', label: 'Stickers' }
                ]}
              />
              <CustomSelect
                value={searchChatJid}
                onChange={val => setSearchChatJid(val)}
                height={34}
                searchable
                searchPlaceholder="Search group or chat..."
                menuMaxHeight={320}
                options={[
                  { value: '', label: 'Group / Chat: All' },
                  ...chats
                    .slice()
                    .sort((a, b) => (a.name || a.jid).localeCompare(b.name || b.jid, undefined, { sensitivity: 'base' }))
                    .map(c => ({ value: c.jid, label: c.name || c.jid }))
                ]}
              />
              <input
                className="in"
                style={{ height: '34px' }}
                placeholder="Sender name or number..."
                value={searchSender}
                onChange={e => setSearchSender(e.target.value)}
              />
              <input
                type="date"
                className="in"
                style={{ height: '34px' }}
                title="From date"
                value={searchDateFrom}
                onChange={e => setSearchDateFrom(e.target.value)}
              />
              <input
                type="date"
                className="in"
                style={{ height: '34px' }}
                title="To date"
                value={searchDateTo}
                onChange={e => setSearchDateTo(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', gap: '7px' }}>
              <button
                className={`pill ${searchFilter === 'all' ? 'pill-connected' : 'pill-connecting'}`}
                style={{ border: 'none', cursor: 'pointer' }}
                onClick={() => setSearchFilter('all')}
              >
                All time
              </button>
              <button
                className={`pill ${searchFilter === 'last30' ? 'pill-connected' : 'pill-connecting'}`}
                style={{ border: 'none', cursor: 'pointer' }}
                onClick={() => setSearchFilter('last30')}
              >
                Last 30 days
              </button>
              <button
                className={`pill ${searchFilter === 'incoming' ? 'pill-connected' : 'pill-connecting'}`}
                style={{ border: 'none', cursor: 'pointer' }}
                onClick={() => setSearchFilter('incoming')}
              >
                Incoming only
              </button>
            </div>

            <div className="card" style={{ flex: 1, overflowY: 'auto' }}>
              {!(searchQuery.trim() || searchType !== 'all' || searchChatJid || searchSender.trim() || searchDateFrom || searchDateTo || searchFilter !== 'all') ? (
                <div className="mut" style={{ textAlign: 'center', marginTop: '60px' }}>
                  Enter keywords or select any type, group, sender, or date filter above to inspect message history.
                </div>
              ) : searchResults.length === 0 ? (
                <div className="mut" style={{ textAlign: 'center', marginTop: '60px' }}>
                  No messages found matching these filters.
                </div>
              ) : (
                searchResults.map((m, idx) => (
                  <div
                    className="li"
                    key={m.id || idx}
                    style={{ cursor: 'pointer' }}
                    onClick={() => {
                      if (m.chat_jid) {
                        handleSelectChat(m.chat_jid, m.id);
                        setTab('inbox');
                      }
                    }}
                  >
                    <Avatar
                      jid={m.chat_jid}
                      initials={getInitials(m.contact_name || 'C')}
                      isGroup={Boolean(m.chat_jid?.endsWith('@g.us'))}
                      version={m.avatar_ver}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 600, fontSize: '13px' }}>{m.contact_name || m.chat_jid}</span>
                        {m.sender_name && (
                          <span className="mut" style={{ fontSize: '11px' }}>· {m.sender_name}</span>
                        )}
                        {m.media_type && (
                          <span style={{ fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: '6px', background: '#E0F2FE', color: '#0369A1', textTransform: 'uppercase' }}>
                            {m.media_type}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: '12px', marginTop: '2px' }}>
                        {m.text
                          ? highlightKeyword(m.text, searchQuery)
                          : (m.media_filename ? `📎 ${m.media_filename}` : '(Media)')}
                      </div>
                    </div>
                    <span className="mut" style={{ fontSize: '11px', flexShrink: 0 }}>
                      {formatChatListTime(m.timestamp)}
                    </span>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {/* ==================== CONNECT TAB ==================== */}
        {tab === 'connect' && (
          <>
            <div className="header-row">
              <div>
                <h1 className="h1">Connect</h1>
                <div className="mut">Link your WhatsApp account (Personal or Business)</div>
              </div>
            </div>

            {isConnected ? (
              <div
                className="card"
                style={{
                  maxWidth: '540px',
                  padding: '24px 28px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '16px'
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                  <div style={{ fontSize: '11px', fontWeight: 700, color: '#54656F', textTransform: 'uppercase', letterSpacing: '0.8px' }}>
                    Device status
                  </div>
                  <div style={{ fontSize: '13px', color: '#667781' }}>
                    Tap device to manage session or log out
                  </div>
                </div>

                {/* WhatsApp Linked Device Item */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '14px 18px',
                    background: '#FFFFFF',
                    border: '1px solid #E2E8F0',
                    borderRadius: '16px',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
                    gap: '14px'
                  }}
                >
                  {/* Device Icon */}
                  <div
                    style={{
                      width: '46px',
                      height: '46px',
                      borderRadius: '12px',
                      background: '#E7FCE3',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0
                    }}
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#008069" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="2" y="3" width="20" height="14" rx="2" ry="2" />
                      <line x1="8" y1="21" x2="16" y2="21" />
                      <line x1="12" y1="17" x2="12" y2="21" />
                    </svg>
                  </div>

                  {/* Device / Phone Number Info */}
                  <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: '15px', fontWeight: 600, color: '#111B21', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {formatPhoneNumber(connectionStatus.phone || connectionStatus.user)}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#667781', marginTop: '2px' }}>
                      <span style={{ display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', background: '#25D366' }} />
                      <span style={{ fontWeight: 500, color: '#008069' }}>Active</span>
                      <span>•</span>
                      <span>WhatsApp Web</span>
                    </div>
                  </div>

                  {/* Log out button */}
                  <button
                    onClick={handleLogout}
                    disabled={isLoggingOut}
                    className="btn-danger"
                    title="Log out of this device"
                    style={{
                      padding: '7px 16px',
                      fontSize: '12px',
                      fontWeight: 600,
                      borderRadius: '9999px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      cursor: 'pointer',
                      flexShrink: 0,
                      background: '#FFF1F2',
                      color: '#E11D48',
                      border: '1px solid #FECDD3',
                      boxShadow: 'none',
                      outline: 'none'
                    }}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
                    </svg>
                    {isLoggingOut ? 'Logging out...' : 'Log out'}
                  </button>
                </div>

                {/* End-to-end encrypted reassurance bar */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#8696A0', fontSize: '11px', marginTop: '2px' }}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                  </svg>
                  <span>Your personal messages are end-to-end encrypted on all your devices.</span>
                </div>
              </div>
            ) : (
              <div className="row" style={{ flex: 1 }}>
                {/* Left Column: QR Code / Pairing Code Card */}
                <div className="card" style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '14px', padding: '24px' }}>
                  {/* Method Switcher: QR Code vs Phone Pairing Code */}
                  <div style={{ display: 'inline-flex', background: '#EAF2EE', borderRadius: '10px', padding: '3px', marginBottom: '8px', gap: '3px' }}>
                      <button
                        type="button"
                        onClick={() => setConnectMode('qr')}
                        style={{
                          padding: '6px 14px',
                          fontSize: '12px',
                          fontWeight: 600,
                          borderRadius: '8px',
                          border: 'none',
                          background: connectMode === 'qr' ? '#ffffff' : 'transparent',
                          color: connectMode === 'qr' ? '#0B2B26' : '#5A7268',
                          boxShadow: connectMode === 'qr' ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
                          cursor: 'pointer'
                        }}
                      >
                        QR Code
                      </button>
                      <button
                        type="button"
                        onClick={() => setConnectMode('code')}
                        style={{
                          padding: '6px 14px',
                          fontSize: '12px',
                          fontWeight: 600,
                          borderRadius: '8px',
                          border: 'none',
                          background: connectMode === 'code' ? '#ffffff' : 'transparent',
                          color: connectMode === 'code' ? '#0B2B26' : '#5A7268',
                          boxShadow: connectMode === 'code' ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
                          cursor: 'pointer'
                        }}
                      >
                        Phone Pairing Code
                      </button>
                    </div>

                    {connectMode === 'qr' ? (
                      <>
                        {qrLoading || !connectionStatus.qrDataUrl ? (
                          <div
                            style={{
                              width: '230px',
                              height: '230px',
                              background: '#F8FBF9',
                              border: '1px solid #E1EBE5',
                              borderRadius: '18px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexDirection: 'column',
                              gap: '14px',
                              boxShadow: 'inset 0 1px 3px rgba(0,0,0,0.02)'
                            }}
                          >
                            <div className="spinner" />
                            <div className="mut" style={{ fontSize: '12px', fontWeight: 500, color: '#2B5A4E' }}>
                              {qrLoading ? 'Refreshing QR code...' : 'Generating QR code...'}
                            </div>
                          </div>
                        ) : (
                          <img
                            src={connectionStatus.qrDataUrl}
                            alt="WhatsApp QR Code"
                            width={230}
                            height={230}
                            style={{ borderRadius: '18px', border: '1px solid #E1E9E5', boxShadow: '0 4px 12px rgba(0,0,0,0.06)', display: 'block' }}
                          />
                        )}

                        {/* Compact Refresh Icon Button directly under the QR code */}
                        <button
                          onClick={handleReconnect}
                          disabled={qrLoading}
                          title="Refresh QR Code"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                            background: '#F0F7F4',
                            border: '1px solid #D3DFD9',
                            borderRadius: '9999px',
                            padding: '6px 14px',
                            fontSize: '11px',
                            fontWeight: 600,
                            color: '#0B2B26',
                            cursor: qrLoading ? 'not-allowed' : 'pointer',
                            opacity: qrLoading ? 0.7 : 1,
                            transition: 'all 0.15s ease'
                          }}
                        >
                          <svg
                            width="13"
                            height="13"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            style={{
                              animation: qrLoading ? 'spin 0.75s linear infinite' : 'none'
                            }}
                          >
                            <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
                          </svg>
                          {qrLoading ? 'Refreshing...' : 'Refresh QR'}
                        </button>
                      </>
                    ) : (
                      /* Phone Pairing Code View */
                      <div style={{ width: '100%', maxWidth: '320px', display: 'flex', flexDirection: 'column', gap: '14px', alignItems: 'center' }}>
                        <div style={{ width: '100%' }}>
                          <label style={{ fontSize: '12px', fontWeight: 600, color: '#0B2B26', display: 'block', marginBottom: '6px' }}>
                            Phone Number with Country Code
                          </label>
                          <input
                            type="text"
                            placeholder="e.g. +1234567890"
                            value={pairPhone}
                            onChange={(e) => setPairPhone(e.target.value)}
                            style={{
                              width: '100%',
                              padding: '10px 14px',
                              borderRadius: '8px',
                              border: '1px solid #D3DFD9',
                              fontSize: '14px',
                              background: '#FBFDFB'
                            }}
                          />
                        </div>

                        {pairError && (
                          <div style={{ color: '#D9383A', fontSize: '12px', textAlign: 'center' }}>
                            {pairError}
                          </div>
                        )}

                        <button
                          type="button"
                          onClick={handleRequestPairCode}
                          disabled={pairLoading}
                          className="btn btn-primary"
                          style={{ width: '100%', padding: '10px', fontSize: '13px' }}
                        >
                          {pairLoading ? 'Requesting Code...' : 'Get Pairing Code'}
                        </button>

                        {pairCode && (
                          <div style={{ marginTop: '10px', textAlign: 'center', width: '100%', background: '#F0F7F4', border: '1px solid #B8DACB', borderRadius: '12px', padding: '16px' }}>
                            <div className="mut" style={{ fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 600 }}>Your 8-Digit Pairing Code</div>
                            <div style={{ fontSize: '26px', fontWeight: 800, letterSpacing: '4px', color: '#0B2B26', margin: '8px 0', fontFamily: 'monospace' }}>
                              {pairCode}
                            </div>
                            <div className="mut" style={{ fontSize: '12px' }}>
                              Enter this code on your phone when prompted.
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                </div>

              {/* Right Column: Instructions */}
              <div className="card" style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '28px 24px' }}>
                <div style={{ fontWeight: 700, fontSize: '16px', marginBottom: '20px' }}>How to link</div>
                
                {connectMode === 'qr' ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', fontSize: '14px', lineHeight: '1.6', color: '#1f2937' }}>
                        <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline' }}>
                          <span style={{ fontWeight: 700, color: '#0B2B26', minWidth: '16px' }}>1.</span>
                          <span>Open <b>WhatsApp</b> on your mobile phone</span>
                        </div>

                        <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline' }}>
                          <span style={{ fontWeight: 700, color: '#0B2B26', minWidth: '16px' }}>2.</span>
                          <span>Tap <b>Settings</b> &rarr; <b>Linked devices</b></span>
                        </div>

                        <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline' }}>
                          <span style={{ fontWeight: 700, color: '#0B2B26', minWidth: '16px' }}>3.</span>
                          <span>Tap <b>Link a device</b> and point your camera at the QR code</span>
                        </div>

                        <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline' }}>
                          <span style={{ fontWeight: 700, color: '#0B2B26', minWidth: '16px' }}>4.</span>
                          <span>Chats and messages will automatically sync</span>
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', fontSize: '14px', lineHeight: '1.6', color: '#1f2937' }}>
                        <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline' }}>
                          <span style={{ fontWeight: 700, color: '#0B2B26', minWidth: '16px' }}>1.</span>
                          <span>Open <b>WhatsApp</b> on your mobile phone</span>
                        </div>

                        <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline' }}>
                          <span style={{ fontWeight: 700, color: '#0B2B26', minWidth: '16px' }}>2.</span>
                          <span>Tap <b>Settings</b> &rarr; <b>Linked devices</b> &rarr; <b>Link a device</b></span>
                        </div>

                        <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline' }}>
                          <span style={{ fontWeight: 700, color: '#0B2B26', minWidth: '16px' }}>3.</span>
                          <span>Tap <b>Link with phone number instead</b> at the bottom</span>
                        </div>

                        <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline' }}>
                          <span style={{ fontWeight: 700, color: '#0B2B26', minWidth: '16px' }}>4.</span>
                          <span>Enter the <b>8-digit pairing code</b> displayed on your screen</span>
                        </div>
                      </div>
                    )}
                </div>
              </div>
            )}
          </>
        )}

        {/* ==================== SETTINGS TAB ==================== */}
        {tab === 'settings' && (
          <>
            <div className="header-row">
              <div>
                <h1 className="h1">Settings</h1>
                <div className="mut">Control which WhatsApp chats are synced and visible in the dashboard</div>
              </div>
              <span className="pill pill-connected">
                Active: {chatScope === 'groups' ? 'Group chats only' : chatScope === 'direct' ? 'One-on-one only' : 'All chats'}
              </span>
            </div>

            <div className="card" style={{ maxWidth: '640px', padding: '22px 24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: '15px', color: '#0B1F1A' }}>Chat Sync &amp; Visibility Scope</div>
                <div className="mut" style={{ marginTop: '3px' }}>
                  Select whether to sync and display group chats only, 1-on-1 chats only, or all chats. Click Sync Now to apply immediately.
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {CHAT_SCOPE_OPTIONS.map(opt => {
                  const checked = pendingScope === opt.id;
                  return (
                    <label
                      key={opt.id}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: '12px',
                        padding: '13px 16px',
                        borderRadius: '14px',
                        border: checked ? '1.5px solid #25D366' : '1px solid #E1EBE5',
                        background: checked ? '#F2FBF5' : '#FFFFFF',
                        cursor: 'pointer',
                        transition: 'all 0.15s ease'
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => setPendingScope(opt.id)}
                        style={{
                          width: '17px',
                          height: '17px',
                          marginTop: '2px',
                          accentColor: '#25D366',
                          cursor: 'pointer',
                          flexShrink: 0
                        }}
                      />
                      <div style={{ flex: 1 }}>
                        <div style={{ fontWeight: 600, fontSize: '13px', color: '#0B1F1A', display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span>{opt.title}</span>
                          {chatScope === opt.id && (
                            <span style={{ fontSize: '10px', fontWeight: 700, background: '#DFF8E9', color: '#0A6B3A', padding: '2px 8px', borderRadius: '9999px' }}>
                              Current
                            </span>
                          )}
                        </div>
                        <div className="mut" style={{ marginTop: '2px', fontSize: '12px' }}>{opt.desc}</div>
                      </div>
                    </label>
                  );
                })}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '6px', borderTop: '1px solid #EDF2EF', gap: '12px' }}>
                <div className="mut" style={{ fontSize: '12px' }}>
                  {syncStatus.message || 'Ready to sync'}
                </div>
                <button
                  type="button"
                  className="btn"
                  disabled={isApplyingScope || isSyncing}
                  onClick={() => handleApplyChatScopeAndSync(pendingScope, true)}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ animation: (isApplyingScope || isSyncing) ? 'spin 0.75s linear infinite' : 'none' }}
                  >
                    <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
                  </svg>
                  {isApplyingScope || isSyncing ? 'Syncing...' : 'Sync Now'}
                </button>
              </div>
            </div>

            {/* Chat & Rule Filter Background Theme Card */}
            <div className="card" style={{ maxWidth: '640px', padding: '22px 24px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: '15px', color: '#0B1F1A' }}>Chat Window &amp; Rule Filter Background</div>
                <div className="mut" style={{ marginTop: '3px' }}>
                  Switch the Inbox chat window and right-hand rule filter sidebar between White (Light) and Black (Dark), just like WhatsApp.
                </div>
              </div>

              <div style={{ display: 'flex', gap: '12px' }}>
                {(
                  [
                    {
                      id: 'light' as const,
                      title: 'White (Light)',
                      desc: 'Classic light chat canvas & white rule sidebar',
                      bgPreview: '#F5EFEB',
                      bubbleOut: '#D9FDD3',
                      bubbleIn: '#FFFFFF',
                      borderPreview: '#D3DFD9'
                    },
                    {
                      id: 'dark' as const,
                      title: 'Black (Dark)',
                      desc: 'WhatsApp dark chat canvas & dark rule sidebar',
                      bgPreview: '#0B141A',
                      bubbleOut: '#005C4B',
                      bubbleIn: '#202C33',
                      borderPreview: '#2A3942'
                    }
                  ] as const
                ).map(opt => {
                  const selected = chatTheme === opt.id;
                  return (
                    <label
                      key={opt.id}
                      style={{
                        flex: 1,
                        display: 'flex',
                        alignItems: 'center',
                        gap: '12px',
                        padding: '13px 16px',
                        borderRadius: '14px',
                        border: selected ? '1.5px solid #25D366' : '1px solid #E1EBE5',
                        background: selected ? '#F2FBF5' : '#FFFFFF',
                        cursor: 'pointer',
                        transition: 'all 0.15s ease'
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => setChatTheme(opt.id)}
                        style={{
                          width: '17px',
                          height: '17px',
                          accentColor: '#25D366',
                          cursor: 'pointer',
                          flexShrink: 0
                        }}
                      />
                      <div
                        style={{
                          width: '40px',
                          height: '32px',
                          borderRadius: '8px',
                          background: opt.bgPreview,
                          border: `1px solid ${opt.borderPreview}`,
                          padding: '4px',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          flexShrink: 0
                        }}
                      >
                        <div style={{ width: '65%', height: '8px', borderRadius: '4px', background: opt.bubbleIn }} />
                        <div style={{ width: '65%', height: '8px', borderRadius: '4px', background: opt.bubbleOut, alignSelf: 'flex-end' }} />
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: '13px', color: '#0B1F1A' }}>{opt.title}</div>
                        <div className="mut" style={{ fontSize: '11px', marginTop: '2px' }}>{opt.desc}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* Sync History Card */}
            <div className="card" style={{ maxWidth: '640px', padding: '22px 24px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: '15px', color: '#0B1F1A' }}>Sync History</div>
                  <div className="mut" style={{ marginTop: '3px' }}>
                    {syncStatus.state === 'syncing'
                      ? 'Syncing latest messages and media from WhatsApp...'
                      : `${chatScope === 'groups' ? 'Group chats' : chatScope === 'direct' ? '1-on-1 chats' : 'Direct & group chats'} synced live ${syncStatus.lastSyncedAt ? '· Last updated ' + formatMessageTime(syncStatus.lastSyncedAt) : ''}`}
                  </div>
                </div>
                {syncStatus.state === 'syncing' ? (
                  <span className="pill pill-connecting">Sync in progress...</span>
                ) : (
                  <span className="pill pill-connected">Sync Complete · {chats.length} chats synced</span>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '220px', overflowY: 'auto', paddingRight: '6px' }}>
                {syncHistory.length === 0 ? (
                  <div className="mut" style={{ fontSize: '12px', padding: '8px 0' }}>
                    Current status: {syncStatus.message || `Synced ${chats.length} chats`}
                    {syncStatus.lastSyncedAt ? ` (${formatMessageTime(syncStatus.lastSyncedAt)})` : ''}. Click Sync Now to record a new entry.
                  </div>
                ) : (
                  syncHistory.map(item => (
                    <div
                      key={item.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        padding: '9px 12px',
                        borderRadius: '12px',
                        border: '1px solid #E1EBE5',
                        background: '#F8FBF9'
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: '12px', fontWeight: 600, color: '#0B1F1A' }}>
                          {item.message || `Synced ${item.chats_count} chats · ${item.messages_count} messages`}
                        </div>
                        <div className="mut" style={{ fontSize: '11px', marginTop: '2px' }}>
                          Scope: {item.scope === 'groups' ? 'Group chats only' : item.scope === 'direct' ? 'One-on-one only' : 'All chats'}
                        </div>
                      </div>
                      <span className="mut" style={{ fontSize: '11px', flexShrink: 0 }}>
                        {formatChatListTime(item.created_at)} · {formatMessageTime(item.created_at)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Separate Edit Rule Modal */}
      {editingRule && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(4px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 9999,
            padding: '20px'
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingRule(null);
          }}
        >
          <div
            className="card"
            style={{
              width: '100%',
              maxWidth: '540px',
              maxHeight: '90vh',
              overflowY: 'auto',
              backgroundColor: '#FFFFFF',
              borderRadius: '16px',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
              border: '1px solid #E2E8F0',
              padding: '24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px'
            }}
          >
            {/* Modal Header */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid #F1F5F9', paddingBottom: '14px' }}>
              <div>
                <div style={{ fontWeight: 800, fontSize: '18px', color: '#0F172A', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                    </svg>
                    Edit Filter Rule
                  </span>
                </div>
                <div style={{ fontSize: '12px', color: '#64748B', marginTop: '2px' }}>
                  Configure filter words, @mentions, and conversation conditions
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditingRule(null)}
                style={{
                  background: '#F1F5F9',
                  border: 'none',
                  borderRadius: '50%',
                  width: '32px',
                  height: '32px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#64748B',
                  cursor: 'pointer',
                  fontSize: '16px',
                  fontWeight: 700
                }}
                title="Close"
              >
                ✕
              </button>
            </div>

            {/* Field: Rule Name */}
            <div>
              <div className="k" style={{ fontSize: '10px', color: '#475569', marginBottom: '4px' }}>RULE NAME</div>
              <input
                className="in"
                style={{ width: '100%', height: '36px', fontSize: '13px' }}
                placeholder="e.g. Birthday & All Mentions"
                value={editName}
                onChange={e => setEditName(e.target.value)}
              />
            </div>

            {/* Field: Words Filter (Interactive Add & Delete Chips) */}
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                <div className="k" style={{ fontSize: '10px', color: '#475569' }}>FILTER WORDS (KEYWORDS)</div>
                <span style={{ fontSize: '11px', color: '#0284C7', fontWeight: 600 }}>{editWords.length} words added</span>
              </div>
              <div style={{ fontSize: '11px', color: '#64748B', marginBottom: '6px' }}>
                Messages matching any of these words will be highlighted and filtered. Click ✕ to delete any word.
              </div>

              {/* Existing words chips list */}
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '6px',
                  minHeight: '38px',
                  padding: '8px',
                  backgroundColor: '#F8FAFC',
                  border: '1px solid #E2E8F0',
                  borderRadius: '8px',
                  maxHeight: '120px',
                  overflowY: 'auto'
                }}
              >
                {editWords.length === 0 ? (
                  <span style={{ fontSize: '12px', color: '#94A3B8', fontStyle: 'italic', alignSelf: 'center' }}>
                    No words added yet. Type a word below and click &quot;+ Add&quot;
                  </span>
                ) : (
                  editWords.map((word, idx) => (
                    <span
                      key={idx}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        backgroundColor: '#EFF6FF',
                        color: '#1D4ED8',
                        border: '1px solid #BFDBFE',
                        borderRadius: '16px',
                        padding: '3px 10px',
                        fontSize: '12px',
                        fontWeight: 600,
                        boxShadow: '0 1px 2px rgba(0,0,0,0.03)'
                      }}
                    >
                      <span>{word}</span>
                      <button
                        type="button"
                        onClick={() => handleDeleteEditWord(idx)}
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: '#EF4444',
                          cursor: 'pointer',
                          padding: '0 2px',
                          fontSize: '14px',
                          fontWeight: 700,
                          lineHeight: 1
                        }}
                        title={`Delete "${word}"`}
                      >
                        ✕
                      </button>
                    </span>
                  ))
                )}
              </div>

              {/* Add new word input row */}
              <div style={{ display: 'flex', gap: '8px', marginTop: '8px' }}>
                <input
                  className="in"
                  style={{ flex: 1, height: '36px', fontSize: '13px' }}
                  placeholder="Type a word (e.g. birthday, wish, celebrate) and press Add..."
                  value={newWordInput}
                  onChange={e => setNewWordInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddEditWord();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn"
                  style={{
                    padding: '0 16px',
                    height: '36px',
                    fontSize: '12px',
                    fontWeight: 700,
                    background: '#0284C7',
                    borderColor: '#0284C7',
                    color: '#FFFFFF'
                  }}
                  onClick={handleAddEditWord}
                >
                  + Add word
                </button>
              </div>
            </div>

            {/* Field: @ Mentions Filter (Dropdown) */}
            <div>
              <div className="k" style={{ fontSize: '10px', color: '#475569', marginBottom: '4px' }}>@ MENTIONS FILTER (DROPDOWN)</div>
              <div style={{ fontSize: '11px', color: '#64748B', marginBottom: '6px' }}>
                Select which WhatsApp @mentions trigger this filter rule:
              </div>
              <CustomSelect
                value={editMention}
                onChange={setEditMention}
                height={36}
                options={[
                  { value: 'none', label: 'No mention filter (Match by keywords only)' },
                  { value: 'all', label: 'Mentions @all / @everyone (Group broadcasts)' },
                  { value: 'owner', label: `Mentions Account Owner (${ownerInfo.name} · ${formatPhoneNumber(ownerInfo.phone)})` },
                  { value: 'anyone', label: 'Mentions any person (@...)' }
                ]}
              />
            </div>

            {/* Field: Scope & Condition */}
            <div>
              <div className="k" style={{ fontSize: '10px', color: '#475569', marginBottom: '4px' }}>CONVERSATION SCOPE</div>
              <CustomSelect
                value={editCondition}
                onChange={setEditCondition}
                height={36}
                options={[
                  { value: 'All chats', label: 'All chats (Groups & Direct messages)' },
                  { value: 'Chat is a group', label: 'Chat is a group (Group conversations only)' },
                  { value: 'Chat is not a group', label: 'Chat is not a group (Direct messages only)' }
                ]}
              />

              {/* Group Conversation note */}
              <div style={{ marginTop: '8px', background: '#F0F9FF', border: '1px solid #BAE6FD', borderRadius: '8px', padding: '9px 12px', fontSize: '11px', color: '#0369A1', lineHeight: '1.45' }}>
                <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                      <circle cx="9" cy="7" r="4" />
                      <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                    </svg>
                    Group Conversation Notice
                  </span>
                </div>
                <div style={{ marginTop: '2px' }}>
                  Rules configured for <i>&quot;Chat is not a group&quot;</i> will not match inside group chats. Use <b>All chats</b> or <b>Chat is a group</b> to include group messages.
                </div>
              </div>
            </div>

            {/* Field: Action */}
            <div>
              <div className="k" style={{ fontSize: '10px', color: '#475569', marginBottom: '4px' }}>RULE ACTION</div>
              <CustomSelect
                value={editAction}
                onChange={setEditAction}
                height={36}
                options={[
                  { value: 'Filter & Highlight', label: 'Filter & Highlight (Inbox Reading Filter)' },
                  { value: 'Auto-reply', label: 'Auto-reply (Send automated response)' }
                ]}
              />
            </div>

            {/* Auto-reply fields if action is Auto-reply */}
            {editAction === 'Auto-reply' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', background: '#F8FAFC', padding: '12px', borderRadius: '8px', border: '1px solid #E2E8F0' }}>
                <div>
                  <div className="k" style={{ fontSize: '10px' }}>AUTO-REPLY TEMPLATE</div>
                  <textarea
                    className="in"
                    style={{ width: '100%', height: '60px', marginTop: '4px', fontSize: '12px' }}
                    value={editTemplate}
                    onChange={e => setEditTemplate(e.target.value)}
                    placeholder="e.g. Thanks for contacting us! We will get back to you shortly."
                  />
                </div>
                <div>
                  <div className="k" style={{ fontSize: '10px' }}>DELAY (SECONDS)</div>
                  <input
                    type="number"
                    className="in"
                    style={{ width: '100%', height: '32px', marginTop: '4px' }}
                    min={0}
                    max={60}
                    value={editDelay}
                    onChange={e => setEditDelay(Number(e.target.value))}
                  />
                </div>
              </div>
            )}

            {/* Active Toggle Switch */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 14px', background: '#F8FAFC', borderRadius: '8px', border: '1px solid #E2E8F0' }}>
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600, color: '#0F172A' }}>Rule Status</div>
                <div style={{ fontSize: '11px', color: '#64748B' }}>{editEnabled === 1 ? 'Rule is currently Active and applying filters' : 'Rule is Paused'}</div>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={editEnabled === 1}
                  onChange={e => setEditEnabled(e.target.checked ? 1 : 0)}
                />
                <span className="slider" />
              </label>
            </div>

            {/* Modal Actions Footer */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderTop: '1px solid #F1F5F9', paddingTop: '16px', marginTop: '6px' }}>
              <button
                type="button"
                onClick={handleDeleteRuleFromModal}
                style={{
                  background: 'rgba(239, 68, 68, 0.08)',
                  color: '#EF4444',
                  border: '1px solid rgba(239, 68, 68, 0.25)',
                  borderRadius: '7px',
                  padding: '7px 14px',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="3 6 5 6 21 6" />
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                </svg>
                <span>Delete Rule</span>
              </button>

              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => setEditingRule(null)}
                  style={{
                    background: '#FFFFFF',
                    color: '#64748B',
                    border: '1px solid #CBD5E1',
                    borderRadius: '7px',
                    padding: '7px 16px',
                    fontSize: '12px',
                    fontWeight: 600,
                    cursor: 'pointer'
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={handleSaveEditRule}
                  disabled={isSavingRule}
                  style={{
                    padding: '7px 20px',
                    fontSize: '12px',
                    fontWeight: 700
                  }}
                >
                  {isSavingRule ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================== POST-QR CHAT SCOPE SELECTION MODAL ==================== */}
      {isConnected && showScopePrompt && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.55)',
            backdropFilter: 'blur(4px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 10000,
            padding: '20px'
          }}
        >
          <div
            className="card"
            style={{
              width: '100%',
              maxWidth: '480px',
              backgroundColor: '#FFFFFF',
              borderRadius: '18px',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
              border: '1px solid #E1EBE5',
              padding: '24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px'
            }}
          >
            <div>
              <div style={{ fontWeight: 700, fontSize: '17px', color: '#0B1F1A' }}>
                Choose Chats to Sync &amp; View
              </div>
              <div className="mut" style={{ marginTop: '4px', fontSize: '12px' }}>
                WhatsApp is linked. Select which chats you want in your workspace (you can change this anytime in Settings).
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {CHAT_SCOPE_OPTIONS.map(opt => {
                const checked = pendingScope === opt.id;
                return (
                  <label
                    key={opt.id}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '12px',
                      padding: '12px 14px',
                      borderRadius: '14px',
                      border: checked ? '1.5px solid #25D366' : '1px solid #E1EBE5',
                      background: checked ? '#F2FBF5' : '#FFFFFF',
                      cursor: 'pointer',
                      transition: 'all 0.15s ease'
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => setPendingScope(opt.id)}
                      style={{
                        width: '17px',
                        height: '17px',
                        marginTop: '2px',
                        accentColor: '#25D366',
                        cursor: 'pointer',
                        flexShrink: 0
                      }}
                    />
                    <div>
                      <div style={{ fontWeight: 600, fontSize: '13px', color: '#0B1F1A' }}>{opt.title}</div>
                      <div className="mut" style={{ fontSize: '11px', marginTop: '2px' }}>{opt.desc}</div>
                    </div>
                  </label>
                );
              })}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '6px' }}>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={isApplyingScope}
                onClick={() => handleApplyChatScopeAndSync('all', false)}
              >
                Keep All &amp; Close
              </button>
              <button
                type="button"
                className="btn"
                disabled={isApplyingScope}
                onClick={() => handleApplyChatScopeAndSync(pendingScope, true)}
              >
                {isApplyingScope ? 'Applying & Syncing...' : 'Apply & Sync Now'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
