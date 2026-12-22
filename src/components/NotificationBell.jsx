/**
 * RICT CMMS - Notification Bell Component (v2)
 * Matches old GAS notification panel with inline approve/reject actions.
 * Polls Supabase for all pending notification types every 30 seconds.
 *
 * Types: access requests, WO requests, parts orders,
 *        time entry requests, lab change requests, temp access requests,
 *        volunteer punch approvals
 */

import { mustData, assertWrite, isUniqueViolation, LAB_SIGNUP_UNIQUE_HOUR } from '@/lib/supabaseData';
import React, { useState, useEffect, useRef, useCallback, useMemo, useReducer } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '@/lib/supabase';
import { subscribeWithReconnect } from '@/lib/supabaseRealtime';
import { fetchWeekSignupRequirement } from '@/lib/closureProration';
import { useAuth } from '@/contexts/AuthContext';
import { usePushNotifications } from '@/hooks/usePushNotifications';
import { useDialogA11y } from '@/hooks/useDialogA11y';
import { useRejectionNotification } from '@/hooks/useRejectionNotification';
import { fetchSemesterEnd, semesterEndExpiry, semesterInfoFromEndStr, localTodayStr } from '@/lib/semesterEnd';
import { formatCountdown } from '@/hooks/useAssetCheckouts';
import { generateSafeTcId } from '@/utils/generateSafeTcId';
import PendingAcknowledgmentModal from '@/components/PendingAcknowledgmentModal';
import '@/styles/notification-bell.css';

const REMINDER_INTERVAL = 60000; // Ding every 60 seconds while notifications are pending

/**
 * Human label for a temp access request's requested duration.
 * Anything longer than a week came from the student's "Rest of Semester"
 * option, so show the calendar date instead of a raw day count.
 */
function tempDurationLabel(r) {
  const days = Number(r?.days_requested) || 0;
  if (days > 7 && r?.submitted_date) {
    const end = new Date(r.submitted_date);
    if (!Number.isNaN(end.getTime())) {
      end.setDate(end.getDate() + days);
      return `through ${end.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
    }
  }
  return `for ${days} day${days !== 1 ? 's' : ''}`;
}

export default function NotificationBell() {
  const { user, profile, isSuperAdmin } = useAuth();
  const isInstructor = profile?.role === 'Instructor' || profile?.role === 'Super Admin';
  // "Send test push" is a diagnostic — super admin only. isSuperAdmin is the
  // real (non-emulated) account from AuthContext, so it stays available while
  // emulating; the role check covers anyone else who holds Super Admin.
  const canTestPush = isSuperAdmin || profile?.role === 'Super Admin';
  const [testPushSending, setTestPushSending] = useState(false);
  // Items are kept per-table so realtime events on a single table only re-fetch
  // and update that one slice — instead of re-running 8+ queries on every event.
  // The derived `items` array preserves the original render order.
  const [itemsByTable, setItemsByTable] = useState({
    access: [], wo: [], parts: [], time: [], lab: [], temp: [], help: [], announcement: [], netchg: [], pendingAck: [], absence: [],
  });
  const items = useMemo(() => [
    // Pending asset-checkout acknowledgments float to the top — they're
    // time-sensitive (24-hour expiry) and there's nothing else the user
    // can do that's more important than signing for an asset waiting on them.
    ...(itemsByTable.pendingAck || []),
    ...(itemsByTable.access || []),
    ...(itemsByTable.wo || []),
    ...(itemsByTable.parts || []),
    ...(itemsByTable.time || []),
    ...(itemsByTable.lab || []),
    ...(itemsByTable.temp || []),
    ...(itemsByTable.help || []),
    ...(itemsByTable.announcement || []),
    ...(itemsByTable.netchg || []),
    ...(itemsByTable.absence || []),
  ], [itemsByTable]);
  const [open, setOpen] = useState(false);
  const [hasNew, setHasNew] = useState(false);
  const [actionLoading, setActionLoading] = useState(null);
  const [toast, setToast] = useState(null);
  // Pending acknowledgment modal target (student e-signature flow)
  const [ackModalTarget, setAckModalTarget] = useState(null);
  // Tick every 30s while there's at least one pending-ack item so the live
  // countdown subtitles re-render. Cheap — just a counter increment.
  const [, tickNow] = useReducer((x) => x + 1, 0);
  const panelRef = useRef(null);
  // Track the SET OF IDs from the previous render — not just the count.
  // Using count alone misses the case where one item is approved and a different
  // item arrives in the same poll interval (count stays the same → no sound played).
  // null = first run (don't play sound on initial load).
  const prevIdsRef = useRef(null);
  const navigate = useNavigate();

  // ── Push Notifications ──
  const { pushStatus, subscribeToPush, unsubscribeFromPush } = usePushNotifications();

  // Notification sound using Web Audio API
  // AudioContext must be created/resumed after a user gesture (browser policy)
  const audioCtxRef = useRef(null);

  // Initialize AudioContext on first user interaction with the page
  useEffect(() => {
    const initAudio = () => {
      if (!audioCtxRef.current) {
        audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
      } else if (audioCtxRef.current.state === 'suspended') {
        audioCtxRef.current.resume();
      }
    };
    // Listen for any user gesture to unlock audio
    document.addEventListener('click', initAudio, { once: false });
    document.addEventListener('keydown', initAudio, { once: false });
    return () => {
      document.removeEventListener('click', initAudio);
      document.removeEventListener('keydown', initAudio);
    };
  }, []);

  const playNotificationSound = useCallback(() => {
    try {
      const ctx = audioCtxRef.current;
      if (!ctx || ctx.state === 'closed') {
        // Create fresh if needed
        audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
      }
      const ac = audioCtxRef.current;
      if (ac.state === 'suspended') ac.resume();

      // Two-tone chime
      [520, 680].forEach((freq, i) => {
        const osc = ac.createOscillator();
        const gain = ac.createGain();
        osc.connect(gain);
        gain.connect(ac.destination);
        osc.frequency.value = freq;
        osc.type = 'sine';
        gain.gain.setValueAtTime(0.15, ac.currentTime + i * 0.15);
        gain.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + i * 0.15 + 0.4);
        osc.start(ac.currentTime + i * 0.15);
        osc.stop(ac.currentTime + i * 0.15 + 0.4);
      });
    } catch (e) { console.warn('Audio playback failed:', e); }
  }, []);

  // Approve access modal
  const [roleModal, setRoleModal] = useState(null);
  const [selectedRole, setSelectedRole] = useState('Student');
  // Approve temp access modal
  const [tempModal, setTempModal] = useState(null);
  const [tempRole, setTempRole] = useState('Work Study');
  const [tempDays, setTempDays] = useState(3);
  // Semester end ({ endDate, daysLeft, label } or null) — powers the "Rest of Semester" option
  const [tempSemester, setTempSemester] = useState(null);
  // 'days' = expire now + tempDays; 'semester' = end of semester day; 'custom' = end of tempCustomDate
  const [tempDurationMode, setTempDurationMode] = useState('days');
  // YYYY-MM-DD chosen by the instructor when tempDurationMode === 'custom'
  const [tempCustomDate, setTempCustomDate] = useState('');
  // Permission-type temp access approval state
  const [tempApprovePerms, setTempApprovePerms] = useState({});
  // Reject reason modal
  const [rejectModal, setRejectModal] = useState(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectSaving, setRejectSaving] = useState(false);
  const [rejectError, setRejectError] = useState('');
  // Every bell rejection now asks why and tells the requester (bell + email + audit).
  const { sendRejectionNotification } = useRejectionNotification();
  // Lab partial-approval modal
  const [labModal, setLabModal] = useState(null);
  const [labApproveAdds, setLabApproveAdds] = useState({});    // slotKey → true/false
  const [labApproveCancels, setLabApproveCancels] = useState({}); // slotKey → true/false

  const uName = () => profile ? `${profile.first_name} ${profile.last_name?.charAt(0)}.` : '';
  const fullName = () => profile ? `${profile.first_name} ${profile.last_name}` : '';

  const showToast = useCallback((msg, type = 'info', duration = 3500) => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), duration);
  }, []);

  // ── Send test push (super admin diagnostic) ──────────────────────────────
  // Invokes send-push directly (same function the DB webhooks call) and
  // reports what the push services accepted. "Sent" means FCM/APNs took the
  // message — if a phone still stays silent, the block is on the phone
  // (OS-level notification setting, battery restriction), not in the app.
  const sendTestPush = useCallback(async () => {
    if (testPushSending) return;
    setTestPushSending(true);
    try {
      const { data, error } = await supabase.functions.invoke('send-push', {
        body: { type: 'test' },
      });
      if (error) {
        // supabase-js only says "non-2xx status code". The real reason is in
        // the Response it attaches as error.context — surface status + body
        // so the toast is actionable (e.g. "400 — Missing required fields"
        // means the Edge Function hasn't been redeployed yet).
        let detail = error.message || 'request failed';
        const status = error?.context?.status;
        try {
          const j = await error.context?.clone?.().json();
          if (j?.error) detail = j.error + (j.details ? ` (${j.details})` : '');
        } catch { /* body not JSON — keep supabase-js message */ }
        throw new Error(status ? `${status} — ${detail}` : detail);
      }
      if (data?.error) throw new Error(data.error);
      const sent = Number(data?.sent ?? 0);
      const expired = Number(data?.expired ?? 0);
      const failed = Number(data?.failed ?? 0);
      const total = Number(data?.total ?? 0);
      if (total === 0) {
        showToast('Test push: no devices subscribed', 'info', 6000);
      } else {
        const hint = sent > 0 && failed === 0
          ? ' If a phone stays silent, check its notification settings.'
          : '';
        showToast(
          `Test push — Sent ${sent} · Expired ${expired} · Failed ${failed}.${hint}`,
          failed > 0 ? 'error' : 'success',
          7000
        );
      }
    } catch (e) {
      console.error('[NotificationBell] Test push failed:', e);
      showToast(`Test push failed: ${e?.message || 'unknown error'}`, 'error', 6000);
    } finally {
      setTestPushSending(false);
    }
  }, [testPushSending, showToast]);

  // Close panel on outside click
  useEffect(() => {
    const handler = (e) => {
      if (panelRef.current && !panelRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // ── A11y: Escape closes the bell panel (non-modal popover, no focus trap) ──
  // Modal dialogs below get their own Escape + focus-trap via useDialogA11y.
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  // ── A11y: per-modal Escape + focus trap + focus return (WCAG 2.1.1, 2.4.3) ──
  // Each useDialogA11y call returns a ref that gets attached to the modal root.
  // Closing handlers wrap setX(null) so the hook's keydown listener can fire them.
  const closeRoleModal   = useCallback(() => setRoleModal(null),   []);
  const closeTempModal   = useCallback(() => setTempModal(null),   []);
  const closeLabModal    = useCallback(() => setLabModal(null),    []);
  // Don't let Escape / overlay click drop the dialog mid-save.
  const rejectSavingRef = useRef(false);
  useEffect(() => { rejectSavingRef.current = rejectSaving; }, [rejectSaving]);
  const closeRejectModal = useCallback(() => { if (!rejectSavingRef.current) setRejectModal(null); }, []);
  const roleDialogRef    = useDialogA11y(!!roleModal,   closeRoleModal);
  const tempDialogRef    = useDialogA11y(!!tempModal,   closeTempModal);
  const labDialogRef     = useDialogA11y(!!labModal,    closeLabModal);
  const rejectDialogRef  = useDialogA11y(!!rejectModal, closeRejectModal);

  // Material Icons
  useEffect(() => {
    if (!document.querySelector('link[href*="Material+Icons"]')) {
      const link = document.createElement('link');
      link.href = 'https://fonts.googleapis.com/icon?family=Material+Icons';
      link.rel = 'stylesheet';
      document.head.appendChild(link);
    }
  }, []);

  // ── POLL NOTIFICATIONS — per-table fetchers ──
  // Each table has its own fetcher that updates only its slice of `itemsByTable`.
  // This way, a realtime event on one table only re-runs that one query — instead
  // of the original monolithic fetchNotifications which re-ran 8+ queries on every
  // change to any of the 9 watched tables (including time_clock punch in/out events).

  const fetchAccessRequests = useCallback(async () => {
    if (!profile?.email || !isInstructor) {
      setItemsByTable(prev => ({ ...prev, access: [] }));
      return;
    }
    const _items = [];
    // 1. Access requests
    try {
      const { data, error } = await supabase.from('access_requests').select('*').eq('status', 'Pending').order('request_date', { ascending: false });
      if (error) console.warn('NotifBell: access_requests error:', error.message);
      (data || []).forEach(r => _items.push({ id: `access-${r.request_id}`, type: 'access', icon: 'person_add', color: '#fab005', title: `${r.first_name || ''} ${r.last_name || ''}`.trim() || r.email, subtitle: r.email, date: r.request_date, raw: r }));
    } catch (e) { console.warn('NotifBell: access_requests exception:', e.message); }
    setItemsByTable(prev => ({ ...prev, access: _items }));
  }, [profile?.email, isInstructor]);

  // Pending asset checkouts awaiting THIS user's e-signature.
  // Anyone can have one (instructors can request from each other too), so this
  // fetcher is NOT gated on isInstructor. Filter is the user's own email.
  // Subtitles are computed at render time so countdowns stay live without
  // requiring the fetcher to re-run.
  const fetchPendingAcknowledgments = useCallback(async () => {
    if (!profile?.email) {
      setItemsByTable(prev => ({ ...prev, pendingAck: [] }));
      return;
    }
    const myEmail = profile.email.toLowerCase();
    const _items = [];
    try {
      const { data, error } = await supabase
        .from('asset_checkouts')
        .select('checkout_id, asset_id, asset_name, asset_serial_number, user_id, user_email, user_name, expected_return, checkout_condition, checkout_notes, requested_by, requested_at, expires_at, status')
        .eq('user_email', myEmail)
        .eq('status', 'pending_acknowledgment')
        .order('expires_at', { ascending: true });
      if (error) console.warn('NotifBell: asset_checkouts error:', error.message);
      (data || []).forEach(r => {
        // Drop rows the client believes are already expired — server's pg_cron
        // will catch up shortly and the realtime listener will refresh.
        if (r.expires_at && new Date(r.expires_at).getTime() <= Date.now()) return;
        _items.push({
          id: `pending-ack-${r.checkout_id}`,
          type: 'pending_ack',
          icon: 'verified_user',
          color: '#228be6',
          title: r.asset_name || r.asset_id,
          // subtitle is recomputed in the render block from raw.expires_at
          subtitle: '',
          date: r.requested_at,
          raw: r,
        });
      });
    } catch (e) { console.warn('NotifBell: asset_checkouts exception:', e.message); }
    setItemsByTable(prev => ({ ...prev, pendingAck: _items }));
  }, [profile?.email]);

  const fetchWORequests = useCallback(async () => {
    if (!profile?.email || !isInstructor) {
      setItemsByTable(prev => ({ ...prev, wo: [] }));
      return;
    }
    const _items = [];
    // 2. WO requests
    try {
      const { data, error } = await supabase.from('work_order_requests').select('*').eq('status', 'Pending').order('request_date', { ascending: false });
      if (error) console.warn('NotifBell: work_order_requests error:', error.message);
      (data || []).forEach(r => _items.push({ id: `wo-${r.request_id}`, type: 'wo', icon: 'assignment', color: '#228be6', title: r.description || 'Work Order Request', subtitle: `${r.name || r.created_by || 'Unknown'}${[r.department, r.location].filter(Boolean).length ? ' — ' + [r.department, r.location].filter(Boolean).join(' – ') : ''} — ${r.priority || 'Medium'}`, date: r.request_date, raw: r }));
    } catch (e) { console.warn('NotifBell: work_order_requests exception:', e.message); }
    setItemsByTable(prev => ({ ...prev, wo: _items }));
  }, [profile?.email, isInstructor]);

  const fetchOrders = useCallback(async () => {
    if (!profile?.email || !isInstructor) {
      setItemsByTable(prev => ({ ...prev, parts: [] }));
      return;
    }
    const _items = [];
    // 3. Parts orders
    try {
      const { data, error } = await supabase.from('orders').select('*').eq('status', 'Pending').order('order_date', { ascending: false });
      if (error) console.warn('NotifBell: orders error:', error.message);
      for (const o of (data || [])) {
        // Fetch line items for this order
        let lineItems = [];
        try {
          const li = mustData(await supabase.from('order_line_items').select('description, part_number, quantity, unit_price, subtotal, wo_id').eq('order_id', o.order_id), 'order_line_items.select');
          lineItems = li || [];
        } catch {}
        // Fetch WO descriptions for linked work orders
        const woIds = [...new Set([o.work_order_id, ...lineItems.map(l => l.wo_id)].filter(Boolean))];
        let woDescs = {};
        if (woIds.length > 0) {
          try {
            const wos = mustData(await supabase.from('work_orders').select('wo_id, description').in('wo_id', woIds), 'work_orders.select');
            (wos || []).forEach(w => { woDescs[w.wo_id] = w.description; });
          } catch {}
        }
        _items.push({
          id: `order-${o.order_id}`, type: 'parts', icon: 'local_shipping', color: '#40c057',
          title: o.vendor_name || o.other_vendor || 'Parts Order',
          subtitle: `${o.ordered_by || 'Unknown'} — $${parseFloat(o.total || 0).toFixed(2)}${woIds.length > 0 ? ` — ${woIds.join(', ')}` : ''}`,
          date: o.order_date,
          raw: o,
          lineItems,
          woDescs,
          woIds
        });
      }
    } catch (e) { console.warn('NotifBell: orders exception:', e.message); }
    setItemsByTable(prev => ({ ...prev, parts: _items }));
  }, [profile?.email, isInstructor]);

  const fetchTimeRequests = useCallback(async () => {
    if (!profile?.email || !isInstructor) {
      setItemsByTable(prev => ({ ...prev, time: [] }));
      return;
    }
    const _items = [];
    // 4. Time entry requests
    try {
      const { data, error } = await supabase.from('time_entry_requests').select('*').eq('status', 'Pending');
      if (!error && data) {
        // Format time helper
        const fmtTime = (t) => {
          if (!t) return '';
          const [h, m] = t.split(':');
          const hr = parseInt(h);
          const ampm = hr >= 12 ? 'PM' : 'AM';
          const h12 = hr % 12 || 12;
          return `${h12}:${m || '00'} ${ampm}`;
        };
        // Format time from ISO datetime
        // NOTE: time_clock uses "fake UTC" storage (local hours stored with +00 offset).
        // We must read with getUTCHours/getUTCMinutes to get the correct local display time.
        const fmtTimeFromISO = (iso) => {
          if (!iso) return '';
          const d = new Date(iso);
          if (isNaN(d.getTime())) return '';
          const hr = d.getUTCHours();
          const mn = String(d.getUTCMinutes()).padStart(2, '0');
          const ampm = hr >= 12 ? 'PM' : 'AM';
          const h12 = hr % 12 || 12;
          return `${h12}:${mn} ${ampm}`;
        };

        // Collect edit requests that need original time_clock data
        const editRequests = data.filter(r => r.entry_type === 'Edit' && r.time_clock_record_id);
        const newRequests = data.filter(r => r.entry_type !== 'Edit' || !r.time_clock_record_id);

        // Batch-fetch original time_clock records for edit requests
        let originalRecords = {};
        if (editRequests.length > 0) {
          const tcIds = editRequests.map(r => r.time_clock_record_id).filter(Boolean);
          if (tcIds.length > 0) {
            try {
              const tcData = mustData(await supabase
                .from('time_clock')
                .select('record_id, punch_in, punch_out, total_hours, course_id, class_id')
                .in('record_id', tcIds), 'time_clock.select');
              (tcData || []).forEach(tc => { originalRecords[tc.record_id] = tc; });
            } catch {}
          }
        }

        // Process NEW time entry requests
        newRequests.forEach(r => {
          const timeRange = r.start_time && r.end_time ? `${fmtTime(r.start_time)}–${fmtTime(r.end_time)}` : '';
          _items.push({
            id: `time-${r.request_id}`,
            type: 'time',
            icon: 'event_busy',
            color: '#7c3aed',
            title: `${r.user_name || 'Unknown'} — ${r.course_id || r.class_id || ''}`,
            subtitle: `${r.requested_date || ''} ${timeRange} — ${r.total_hours || 0}h`,
            date: r.created_at,
            raw: r,
            timeDetail: {
              reason: r.reason || '',
              date: r.requested_date || '',
              startTime: fmtTime(r.start_time),
              endTime: fmtTime(r.end_time),
              totalHours: r.total_hours || 0,
              courseId: r.course_id || r.class_id || '',
            }
          });
        });

        // Process EDIT time entry requests with before/after comparison
        editRequests.forEach(r => {
          const original = originalRecords[r.time_clock_record_id] || {};
          const origStartTime = fmtTimeFromISO(original.punch_in);
          const origEndTime = fmtTimeFromISO(original.punch_out);
          const origHours = original.total_hours || 0;
          const newStartTime = fmtTime(r.start_time);
          const newEndTime = fmtTime(r.end_time);
          const newHours = r.total_hours || 0;
          const hoursDelta = Math.round((newHours - origHours) * 100) / 100;

          _items.push({
            id: `time-${r.request_id}`,
            type: 'time_edit',
            icon: 'edit_note',
            color: '#e8590c',
            title: `${r.user_name || 'Unknown'} — ${r.course_id || r.class_id || ''}`,
            subtitle: `Edit: ${r.requested_date || ''} — ${origHours}h → ${newHours}h`,
            date: r.created_at,
            raw: r,
            editDetail: {
              reason: r.reason || '',
              date: r.requested_date || '',
              recordId: r.time_clock_record_id || '',
              origStartTime,
              origEndTime,
              origHours,
              newStartTime,
              newEndTime,
              newHours,
              hoursDelta,
              courseId: r.course_id || r.class_id || '',
            }
          });
        });
      }
    } catch {}
    setItemsByTable(prev => ({ ...prev, time: _items }));
  }, [profile?.email, isInstructor]);

  const fetchLabRequests = useCallback(async () => {
    if (!profile?.email || !isInstructor) {
      setItemsByTable(prev => ({ ...prev, lab: [] }));
      return;
    }
    const _items = [];
    // 5. Lab change requests
    try {
      const { data, error } = await supabase.from('lab_signup_requests').select('*').eq('status', 'Pending').order('submitted_date', { ascending: false });
      if (error) console.warn('NotifBell: lab_signup_requests error:', error.message);
      // for...of so we can await inside (conflict check + week progress)
      for (const r of (data || [])) {
        // ── Parse slot keys into { key, label } objects ──
        const parseSlotObjs = (raw) => {
          try {
            const arr = typeof raw === 'string' ? JSON.parse(raw) : (raw || []);
            return arr.map(s => {
              const [dateStr, hourStr] = (s || '').split('_');
              if (!dateStr || !hourStr) return { key: s, label: s };
              const dt = new Date(dateStr + 'T12:00:00');
              const dayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
              const h = parseInt(hourStr);
              const ampm = h >= 12 ? 'PM' : 'AM';
              const h12 = h % 12 || 12;
              return { key: s, label: `${dayNames[dt.getDay()]} ${dt.getMonth()+1}/${dt.getDate()} ${h12}:00 ${ampm}` };
            });
          } catch { return []; }
        };
        const currentParsed  = parseSlotObjs(r.current_slots);
        const requestedParsed = parseSlotObjs(r.requested_slots);
        const currentKeys  = new Set(currentParsed.map(x => x.key));
        const requestedKeys = new Set(requestedParsed.map(x => x.key));

        // ── Diff ──
        const cancelledObjs = currentParsed.filter(x => !requestedKeys.has(x.key));
        const keptSlots     = currentParsed.filter(x =>  requestedKeys.has(x.key)).map(x => x.label);
        const addedObjs     = requestedParsed.filter(x => !currentKeys.has(x.key));

        // ── Conflict check: are any new slots already full? ──
        const addedWithConflict = [];
        for (const slotObj of addedObjs) {
          const [dateStr, hourStr] = slotObj.key.split('_');
          let conflict = false;
          if (dateStr && hourStr) {
            try {
              const targetDate = new Date(dateStr + 'T12:00:00');
              const hour = parseInt(hourStr);
              const calRow = mustData(await supabase
                .from('lab_calendar').select('max_students')
                .eq('date', targetDate.toISOString()).maybeSingle(), 'lab_calendar.select');
              const maxStudents = calRow?.max_students ?? 24;
              const startTime = `${String(hour).padStart(2, '0')}:00:00`;
              const { count } = await supabase
                .from('lab_signup').select('signup_id', { count: 'exact', head: true })
                .eq('date', targetDate.toISOString())
                .eq('start_time', startTime)
                .neq('status', 'Cancelled');
              conflict = (count || 0) >= maxStudents;
            } catch {}
          }
          addedWithConflict.push({ ...slotObj, conflict });
        }

        // ── Week progress: student's confirmed signups this week for this class ──
        let weekSignupCount = 0;
        let requiredHours = 0;
        let closureLabel = '';
        try {
          const courseId = r.course_id || r.class_id || '';
          const weekStartStr = (r.week_start || '').substring(0, 10);
          if (weekStartStr && courseId) {
            const wStart = new Date(weekStartStr + 'T00:00:00');
            const wEnd   = new Date(weekStartStr + 'T00:00:00');
            wEnd.setDate(wEnd.getDate() + 6);
            wEnd.setHours(23, 59, 59, 999);
            const signupRows = mustData(await supabase
              .from('lab_signup').select('signup_id')
              .eq('user_email', r.user_email)
              .eq('class_id', courseId)
              .neq('status', 'Cancelled')
              .gte('date', wStart.toISOString())
              .lte('date', wEnd.toISOString()), 'lab_signup.select');
            weekSignupCount = (signupRows || []).length;
            const classRow = mustData(await supabase
              .from('classes').select('required_hours, start_date, end_date, finals_start, finals_end')
              .eq('course_id', courseId).eq('status', 'Active').maybeSingle(), 'classes.select');
            // Hours to BOOK. Finals week = flat finals hours; otherwise Closed lab days
            // prorate, and hours done at an off-site event are not expected here.
            const req = await fetchWeekSignupRequirement({
              baseHours: classRow?.required_hours || 0, mondayKey: weekStartStr, cls: classRow,
            });
            requiredHours = req.hours;
            closureLabel = req.eventHours > 0 ? req.eventLabel : req.finalsSplit ? `finals start mid-week (${req.closureLabel} + ${req.examHours}h exam)` : req.isFinals ? 'finals week' : req.closureLabel;
          }
        } catch {}

        _items.push({
          id: `lab-${r.request_id}`, type: 'lab', icon: 'science', color: '#e64980',
          title: `${r.user_name || 'Unknown'} — ${r.course_id || ''}`,
          subtitle: `Week of ${r.week_start || ''}`,
          date: r.submitted_date, raw: r,
          labDetail: {
            reason: r.reason || '',
            // cancelled
            cancelledSlots: cancelledObjs.map(x => x.label),
            cancelledKeys:  cancelledObjs.map(x => x.key),
            // kept (no change needed, display only)
            keptSlots,
            // added — includes conflict flag per slot
            addedSlots:     addedWithConflict.map(x => x.label),
            addedKeys:      addedWithConflict.map(x => x.key),
            addedConflicts: addedWithConflict.map(x => x.conflict),
            // week progress
            weekSignupCount,
            requiredHours,
            closureLabel,
          }
        });
      }
    } catch (e) { console.warn('NotifBell: lab_signup_requests exception:', e.message); }
    setItemsByTable(prev => ({ ...prev, lab: _items }));
  }, [profile?.email, isInstructor]);

  const fetchTempRequests = useCallback(async () => {
    if (!profile?.email || !isInstructor) {
      setItemsByTable(prev => ({ ...prev, temp: [] }));
      return;
    }
    const _items = [];
    // 6. Temp access requests
    try {
      const { data, error } = await supabase.from('temp_access_requests').select('*').eq('status', 'Pending').order('submitted_date', { ascending: false });
      if (error) console.warn('NotifBell: temp_access_requests error:', error.message);
      (data || []).forEach(r => {
        const isPermType = r.request_type === 'permissions';
        const permCount = (r.requested_permissions || []).length;
        const durationLabel = tempDurationLabel(r);
        _items.push({
          id: `temp-${r.request_id}`,
          type: isPermType ? 'temp_perm' : 'temp',
          icon: isPermType ? 'tune' : 'vpn_key',
          color: isPermType ? '#7c3aed' : '#f59f00',
          title: r.user_name || r.user_email,
          subtitle: isPermType
            ? `${permCount} permission${permCount !== 1 ? 's' : ''} ${durationLabel}`
            : `${r.user_current_role || r.current_role || ''} → ${r.requested_role} (${durationLabel})`,
          date: r.submitted_date,
          raw: r,
        });
      });
    } catch (e) { console.warn('NotifBell: temp_access_requests exception:', e.message); }

    // NOTE: Volunteer time clock punches are auto-approved at punch time (no notification needed).
    // Only manual "Log Volunteer Hours" requests (time_entry_requests) require instructor approval.
    setItemsByTable(prev => ({ ...prev, temp: _items }));
  }, [profile?.email, isInstructor]);

  const fetchHelpRequests = useCallback(async () => {
    if (!profile?.email || !isInstructor) {
      setItemsByTable(prev => ({ ...prev, help: [] }));
      return;
    }
    const _items = [];
    // 7. Help requests
    try {
      const { data, error } = await supabase
        .from('help_requests')
        .select('*')
        .eq('status', 'pending')
        .order('requested_at', { ascending: true });
      if (!error && data) {
        data.forEach(r => {
          const locLabel = r.location ? ` — Room ${r.location}` : '';
          _items.push({
            id: `help-${r.request_id}`,
            type: 'help',
            icon: 'help_outline',
            color: '#ef4444',
            title: `${r.user_name || 'Unknown'} needs help`,
            subtitle: `Room ${r.location || 'Unknown'}  •  ${new Date(r.requested_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`,
            date: r.requested_at,
            raw: r,
          });
        });
      }
    } catch (e) { console.warn('NotifBell: help_requests exception:', e.message); }
    setItemsByTable(prev => ({ ...prev, help: _items }));
  }, [profile?.email, isInstructor]);

  const fetchAnnouncements = useCallback(async () => {
    if (!profile?.email) {
      setItemsByTable(prev => ({ ...prev, announcement: [] }));
      return;
    }
    const _items = [];
    // ── ALL USERS: Unread announcements ──
    try {
    const data = mustData(await supabase
      .from('announcements')
      .select('*')
      .eq('recipient_email', profile.email.toLowerCase())
      .eq('read', false)
      .order('created_at', { ascending: false })
      .limit(20), 'announcements.select');
    (data || []).forEach(a => {
      const isWOAssign = a.notification_type === 'wo_assignment';
      const isWODue = a.notification_type === 'wo_due_reminder';
      const isIpReleased = a.notification_type === 'ip_released';
      const isStudentMsg = a.notification_type === 'student_message';
      const isSuggestionNew = a.notification_type === 'suggestion_new';
      const isSuggestionUpdate = a.notification_type === 'suggestion_update';
      const isLabWarning = a.notification_type === 'lab_warning';
      const isLabWarningReset = a.notification_type === 'lab_warning_reset';
      // Type / icon / color matrix:
      //   wo_assignment  → orange clipboard ('assignment_ind')
      //   student_message → green chat bubble ('forum') — visually distinct from
      //                     the system-blue "ANNOUNCEMENT" so instructors can
      //                     see at a glance that a student is reaching out
      //   announcement (default) → blue megaphone ('campaign')
      let type = 'announcement';
      let icon = 'campaign';
      let color = '#0ea5e9';
      let title = a.subject || 'New Announcement';
      let subtitle = `From ${a.sender_name || 'Instructor'}`;
      if (isWOAssign) {
        type = 'wo_assignment';
        icon = 'assignment_ind';
        color = '#f59f00';
        title = a.subject || 'Work Order Assigned';
        subtitle = a.body || `Assigned by ${a.sender_name || 'Instructor'}`;
      } else if (isWODue) {
        // wo_due_reminder → amber clock ('schedule'), written daily by the
        // send-wo-due-reminders Edge Function. Same View WO action as an
        // assignment; the body lists each WO and its due date.
        type = 'wo_due_reminder';
        icon = 'schedule';
        color = '#d97706';
        title = a.subject || 'Work Order Due Soon';
        subtitle = (a.body || '').split('\n\n')[0] || 'A work order assigned to you is coming due';
      } else if (isIpReleased) {
        // ip_released → red router icon, written by useNetworkMap.releaseUserIp
        // when an instructor releases a student's self-assigned IP address.
        type = 'ip_released';
        icon = 'router';
        color = '#dc2626';
        title = a.subject || 'Your IP address was released';
        subtitle = 'Remove the static IP setting from your device';
      } else if (isSuggestionNew) {
        // suggestion_new → amber lightbulb, written by submit_suggestion() for
        // each Suggestion Box viewer. Sender is always "Suggestion Box" — an
        // anonymous suggestion never names its author here.
        type = 'suggestion_new';
        icon = 'lightbulb';
        color = '#f59f00';
        title = a.subject || 'New suggestion';
        subtitle = (a.body || '').split('\n')[0] || 'A new suggestion is in the box';
      } else if (isSuggestionUpdate) {
        // suggestion_update → violet, written by update_suggestion() for the
        // author of a NAMED suggestion when its status or reply changes.
        type = 'suggestion_update';
        icon = 'tips_and_updates';
        color = '#7048e8';
        title = a.subject || 'Update on your suggestion';
        subtitle = (a.body || '').split('\n')[0] || 'Your suggestion was updated';
      } else if (isLabWarning || isLabWarningReset) {
        // lab_warning / lab_warning_reset → written by lab_warning_send() /
        // lab_warning_reset() (20261116_lab_warnings.sql). Kept as type
        // 'announcement' so a click opens the Inbox like any message: the
        // student reads the full text there, and marking it read stamps
        // lab_warnings.seen_at (the "Opened" time instructors see).
        icon = isLabWarning ? 'warning' : 'restart_alt';
        color = isLabWarning ? '#c92a2a' : '#2b8a3e';
        title = a.subject || (isLabWarning ? 'Lab sign-up warning' : 'Lab sign-up warnings reset');
        subtitle = `From ${a.sender_name || 'Instructor'}`;
      } else if (isStudentMsg) {
        type = 'student_message';
        icon = 'forum';
        color = '#10b981';
        title = a.subject || 'Message from Student';
        subtitle = `From ${a.sender_name || 'Student'}`;
      }
      _items.push({
        id: `ann-${a.id}`,
        type,
        icon,
        color,
        title,
        subtitle,
        date: a.created_at,
        raw: a
      });
    });
    } catch {}
    setItemsByTable(prev => ({ ...prev, announcement: _items }));
  }, [profile?.email]);

  // ── INSTRUCTOR ONLY: Pending network change requests ──
  // Surfaces the same "Pending Changes" count shown on /network-map so instructors
  // are alerted via the bell instead of having to visit the page to discover them.
  // One item per pending request → the bell count badge stays accurate, and the
  // Set-based ID comparison fires the ding when a new request arrives even if
  // another was approved in the same poll cycle.
  const fetchNetworkChanges = useCallback(async () => {
    if (!profile?.email || !isInstructor) {
      setItemsByTable(prev => ({ ...prev, netchg: [] }));
      return;
    }
    const _items = [];
    try {
      const data = mustData(await supabase
        .from('network_change_requests')
        .select('request_id, ip_address, change_type, submitted_by_name, submitted_by, submitted_date, reason')
        .eq('status', 'Pending')
        .order('submitted_date', { ascending: false })
        .limit(50), 'network_change_requests.select');
      (data || []).forEach(r => {
        const action =
          r.change_type === 'add' ? 'Add' :
          r.change_type === 'delete' ? 'Delete' :
          r.change_type === 'edit' ? 'Edit' :
          'Change';
        _items.push({
          id: `netchg-${r.request_id}`,
          type: 'netchg',
          icon: 'router',
          color: '#7c3aed',
          title: `${action} ${r.ip_address || 'device'}`,
          subtitle: `Submitted by ${r.submitted_by_name || r.submitted_by || 'someone'}`,
          date: r.submitted_date,
          raw: r,
        });
      });
    } catch {}
    setItemsByTable(prev => ({ ...prev, netchg: _items }));
  }, [profile?.email, isInstructor]);

  // ── INSTRUCTOR ONLY: Pending absence / late submission requests ──
  // Mirrors fetchNetworkChanges: one bell item per Pending absence_requests row
  // (both request types). Review (approve with deduction choice + due date /
  // reject) lives on the Absence / Late Request page, so the bell action is view-only.
  const fetchAbsenceRequests = useCallback(async () => {
    if (!profile?.email || !isInstructor) {
      setItemsByTable(prev => ({ ...prev, absence: [] }));
      return;
    }
    const _items = [];
    try {
      const data = mustData(await supabase
        .from('absence_requests')
        .select('request_id, request_type, assignment_name, user_name, user_email, course_id, class_id, absence_date, due_date, hours_missed, submitted_by_email, submitted_by_name, created_at')
        .eq('status', 'Pending')
        .order('created_at', { ascending: false })
        .limit(50), 'absence_requests.select');
      (data || []).forEach(r => {
        const cls = r.course_id || r.class_id || '';
        const dateLabel = r.absence_date
          ? new Date(r.absence_date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
          : '';
        const isOnBehalf = r.submitted_by_email &&
          r.submitted_by_email.toLowerCase() !== (r.user_email || '').toLowerCase();
        // created_at is fake-UTC (local wall-clock stored as +00). Rebuild a
        // local Date from the UTC accessors so the shared formatTime — which
        // parses naively — shows the correct relative time. Same approach as
        // the getUTCHours() reads used elsewhere in this file.
        const cd = r.created_at ? new Date(r.created_at) : null;
        const createdLocal = cd && !isNaN(cd.getTime())
          ? new Date(cd.getUTCFullYear(), cd.getUTCMonth(), cd.getUTCDate(), cd.getUTCHours(), cd.getUTCMinutes(), cd.getUTCSeconds())
          : null;
        // Late submissions share the table (request_type). Title/subtitle
        // word themselves per type; the bell action is the same page either way.
        const isLate = r.request_type === 'Late Submission';
        // Asked before the work was due (filed ahead, e.g. Guard duty). Inferred
        // from the dates rather than absence_requests.work_turned_in so this
        // list never depends on that migration having run — a request dated
        // before its due date can only have been filed ahead of time.
        const dueStr = r.due_date ? String(r.due_date).substring(0, 10) : '';
        const askingAhead = isLate && !!dueStr && !!r.absence_date &&
          String(r.absence_date).substring(0, 10) < dueStr;
        const dueLabel = dueStr
          ? new Date(dueStr + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
          : '';
        const hrsLabel = isLate
          ? (Number(r.hours_missed) > 0 ? r.hours_missed + 'h lab time requested' : 'no extra lab time')
          : (r.hours_missed ? r.hours_missed + 'h missed' : 'Hours TBD');
        _items.push({
          id: `absence-${r.request_id}`,
          type: 'absence',
          icon: isLate ? 'assignment_late' : 'event_busy',
          color: '#f59f00',
          title: isLate
            ? askingAhead
              ? `${r.user_name || r.user_email} — asking ahead: ${r.assignment_name || 'assignment'} (due ${dueLabel})`
              : `${r.user_name || r.user_email} — late: ${r.assignment_name || 'assignment'} (${dateLabel})`
            : `${r.user_name || r.user_email} — absence ${dateLabel}`,
          subtitle: `${cls ? cls + '  •  ' : ''}${hrsLabel}${isOnBehalf ? '  •  filed by ' + (r.submitted_by_name || 'instructor') : ''}`,
          date: createdLocal || r.created_at,
          raw: r,
        });
      });
    } catch {}
    setItemsByTable(prev => ({ ...prev, absence: _items }));
  }, [profile?.email, isInstructor]);

  // Wrapper used by polling, opening the panel, and post-action refreshes.
  // Each call_site that previously called fetchNotifications still does so —
  // this just dispatches to all per-table fetchers.
  const fetchNotifications = useCallback(() => {
    if (!profile?.email) return;
    fetchAccessRequests();
    fetchPendingAcknowledgments();
    fetchWORequests();
    fetchOrders();
    fetchTimeRequests();
    fetchLabRequests();
    fetchTempRequests();
    fetchHelpRequests();
    fetchAnnouncements();
    fetchNetworkChanges();
    fetchAbsenceRequests();
  }, [profile?.email, fetchAccessRequests, fetchPendingAcknowledgments, fetchWORequests, fetchOrders, fetchTimeRequests, fetchLabRequests, fetchTempRequests, fetchHelpRequests, fetchAnnouncements, fetchNetworkChanges, fetchAbsenceRequests]);

  // ── Play sound on new item arrival ──
  // Compares the SET OF item IDs across renders. This catches the case where one
  // item is approved and a different one arrives in the same poll cycle (count
  // stays the same, but a fresh ID is present, so it should still ring).
  // First render (prevIdsRef.current === null): never ring on initial load.
  useEffect(() => {
    const newIds = new Set(items.map(i => i.id));
    if (prevIdsRef.current !== null) {
      const hasNewItem = [...newIds].some(id => !prevIdsRef.current.has(id));
      if (hasNewItem) {
        setHasNew(true);
        playNotificationSound();
      }
    }
    prevIdsRef.current = newIds;
  }, [items, playNotificationSound]);

  // Poll interval from settings (default 60 seconds, 0 = realtime-only)
  const [pollInterval, setPollInterval] = useState(60000);
  useEffect(() => {
    (async () => {
      try {
        const data = mustData(await supabase
          .from('settings')
          .select('setting_value')
          .eq('setting_key', 'notif_poll_interval')
          .maybeSingle(), 'settings.select');
        if (data?.setting_value) {
          const val = parseInt(data.setting_value, 10);
          if (val === 0) setPollInterval(0);
          else if (val >= 10) setPollInterval(val * 1000);
        }
      } catch (e) { /* keep default */ }
    })();
  }, []);

  // Initial fetch + polling at the configured interval
  useEffect(() => {
    if (!profile?.email) return;
    fetchNotifications();
    if (pollInterval === 0) return; // realtime-only mode
    const interval = setInterval(fetchNotifications, pollInterval);
    return () => clearInterval(interval);
  }, [profile?.email, fetchNotifications, pollInterval]);

  // ── Realtime: dispatch to ONE fetcher per table change ──
  // Previously, ANY event on any of the 9 watched tables re-ran ALL 8 queries.
  // For example, a student punching the time clock would trigger fetches for
  // access_requests, work_order_requests, orders (with N+1 line-item subqueries),
  // lab_signup_requests (with conflict checks), temp_access_requests, etc. — easily
  // 15+ HTTP requests per punch event. Now only the relevant fetcher fires.
  useEffect(() => {
    if (!profile?.email) return;
    const tableToFetcher = {
      access_requests:      fetchAccessRequests,
      asset_checkouts:      fetchPendingAcknowledgments,
      work_order_requests:  fetchWORequests,
      orders:               fetchOrders,
      time_entry_requests:  fetchTimeRequests,
      time_clock:           fetchTimeRequests, // edits reference time_clock rows
      lab_signup_requests:  fetchLabRequests,
      temp_access_requests: fetchTempRequests,
      help_requests:        fetchHelpRequests,
      announcements:        fetchAnnouncements,
      network_change_requests: fetchNetworkChanges,
      absence_requests:     fetchAbsenceRequests,
    };
    const tables = Object.keys(tableToFetcher);
    console.log('[NotificationBell] Setting up per-table realtime subscriptions for:', tables);

    // subscribeWithReconnect re-subscribes automatically on CHANNEL_ERROR /
    // TIMED_OUT with backoff (the poll fallback below still covers gaps).
    const stopRealtime = subscribeWithReconnect('notif-realtime', ch => {
      tables.forEach(table => {
        ch.on(
          'postgres_changes',
          { event: '*', schema: 'public', table },
          (payload) => {
            console.log(`[NotificationBell] Realtime event on ${table}:`, payload.eventType);
            tableToFetcher[table]();
          }
        );
      });
      return ch;
    }, { tag: 'NotificationBell', onReconnect: fetchNotifications });

    return () => {
      console.log('[NotificationBell] Cleaning up realtime channel');
      stopRealtime();
    };
  }, [profile?.email, fetchAccessRequests, fetchPendingAcknowledgments, fetchWORequests, fetchOrders, fetchTimeRequests, fetchLabRequests, fetchTempRequests, fetchHelpRequests, fetchAnnouncements, fetchNetworkChanges, fetchAbsenceRequests]);

  // Pending-ack countdown ticker — only runs while there's at least one
  // pending acknowledgment row, so we don't burn cycles re-rendering the
  // bell when nothing is time-sensitive. Subtitles for pending_ack items
  // are computed in the render block from item.raw.expires_at.
  useEffect(() => {
    const pendingCount = (itemsByTable.pendingAck || []).length;
    if (pendingCount === 0) return;
    const id = setInterval(() => tickNow(), 30_000);
    return () => clearInterval(id);
  }, [itemsByTable.pendingAck]);

  // Persistent ding: play sound every 60 seconds while there are unresolved notifications
  useEffect(() => {
    if (items.length === 0) return;
    const dingInterval = setInterval(() => {
      if (items.length > 0) {
        playNotificationSound();
        setHasNew(true);
      }
    }, 60000);
    return () => clearInterval(dingInterval);
  }, [items.length, playNotificationSound]);

  // ── ACTIONS ──

  // Access Requests
  const approveAccess = (item) => { setRoleModal(item); setSelectedRole('Student'); };
  const confirmApproveAccess = async () => {
    const item = roleModal; if (!item) return; setRoleModal(null); setActionLoading(item.id);
    try {
      const req = item.raw;

      // 1. Mark the access request as approved
      const { error: updateError } = assertWrite(
      await supabase.from('access_requests').update({
        status: 'Approved',
        processed_by: fullName(),
        processed_date: new Date().toISOString()
      }).eq('request_id', req.request_id).select(),
      'access_requests.update'
    );

      if (updateError) {
        console.error('Access request update error:', updateError);
        // Try with just status if other columns don't exist
        const { error: statusOnly } = assertWrite(
      await supabase.from('access_requests')
          .update({ status: 'Approved' })
          .eq('request_id', req.request_id).select(),
      'access_requests.update'
    );
        if (statusOnly) {
          console.error('Status-only update also failed:', statusOnly);
          throw statusOnly;
        }
      }

      // 2. Create the user's profile
      // First check if profile already exists
      const existingProfile = mustData(await supabase
        .from('profiles')
        .select('id')
        .eq('email', req.email)
        .maybeSingle(), 'profiles.select');

      if (existingProfile) {
        // Profile already exists — just update role/status
        await supabase.from('profiles')
          .update({ role: selectedRole, status: 'Active' })
          .eq('email', req.email);
        showToast(`Approved ${req.first_name} as ${selectedRole}!`, 'success');
        fetchNotifications();
        window.dispatchEvent(new CustomEvent('users-updated'));
        setActionLoading(null);
        return;
      }

      // Generate USR#### user_id via counter RPC — required for time cards & reports
      let generatedUserId = null;
      try {
        const { data: nextId } = await supabase.rpc('get_next_id', { p_type: 'user' });
        if (nextId) generatedUserId = nextId;
      } catch (e) {
        console.warn('get_next_id(user) failed, falling back to timestamp ID:', e.message);
        generatedUserId = `USR${Date.now().toString(36).toUpperCase().slice(-4)}`;
      }

      // Insert new profile — try with UUID first, then without
      const uuid = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
      const { error: insertError } = assertWrite(
      await supabase.from('profiles').insert({
        id: uuid,
        email: req.email,
        first_name: req.first_name,
        last_name: req.last_name,
        role: selectedRole,
        status: 'Active',
        user_id: generatedUserId
      }).select(),
      'profiles.insert'
    );

      if (insertError) {
        console.warn('Profile insert with UUID failed:', insertError.message);
        // Try without id
        const { error: noIdError } = assertWrite(
      await supabase.from('profiles').insert({
          email: req.email,
          first_name: req.first_name,
          last_name: req.last_name,
          role: selectedRole,
          status: 'Active',
          user_id: generatedUserId
        }).select(),
      'profiles.insert'
    );
        if (noIdError) throw noIdError;
      }

      // 3. Add to work order assignment rotation
      // Format: "First L." to match existing rotation entries
      try {
        const rotationName = `${req.first_name} ${(req.last_name || '').charAt(0)}.`;
        // Only insert if not already in the rotation (e.g. re-approved user)
        const existingRotation = mustData(await supabase
          .from('assignment_rotation')
          .select('user_email')
          .eq('user_email', req.email)
          .maybeSingle(), 'assignment_rotation.select');
        if (!existingRotation) {
          await supabase.from('assignment_rotation').insert({
            user_name: rotationName,
            user_email: req.email,
            role: selectedRole,
            last_assigned_date: null,
            assignment_count: 0,
            status: 'Active'
          });
        } else {
          // Re-approved user — make sure their role and status are current
          await supabase.from('assignment_rotation')
            .update({ role: selectedRole, status: 'Active' })
            .eq('user_email', req.email);
        }
      } catch (rotErr) {
        console.warn('Assignment rotation insert failed (non-fatal):', rotErr.message);
      }

      // 4. Audit log
      try {
        await supabase.from('audit_log').insert({
          user_email: profile.email,
          user_name: fullName(),
          action: 'Approve Access Request',
          entity_type: 'User',
          entity_id: req.email,
          details: `Approved ${req.first_name} ${req.last_name} as ${selectedRole}`
        });
      } catch {}

      showToast(`Approved ${req.first_name} as ${selectedRole}!`, 'success');
      fetchNotifications();
      window.dispatchEvent(new CustomEvent('users-updated'));
    } catch (e) { showToast('Error: ' + e.message, 'error'); }
    setActionLoading(null);
  };
  // Reject opens the shared reason dialog; the write + notification happen in
  // confirmRejectWithReason so every type asks "why" and tells the requester.
  const openReject = (item, rejectType) => {
    setRejectModal({ ...item, rejectType });
    setRejectReason('');
    setRejectError('');
  };
  const rejectAccess = (item) => openReject(item, 'access');

  // WO Requests — Approve lives on the Work Orders → Requests tab (assign,
  // priority, WO description built from the request, requester email). The
  // old inline approve here used a `WO-${Date.now()}` id (the dashed-timestamp
  // format that broke work logs) and never linked request_id, so it was
  // replaced with a review link. Reject stays here.
  const reviewWO = () => {
    setOpen(false);
    navigate('/work-orders', { state: { view: 'requests' } });
  };
  const rejectWO = (item) => openReject(item, 'wo');

  // Parts Orders
  const approveOrder = async (item) => {
    setActionLoading(item.id);
    try {
      await supabase.from('orders').update({ status: 'Approved', approved_by: fullName(), approved_date: new Date().toISOString() }).eq('order_id', item.raw.order_id);
      // Update linked WOs to "Awaiting Parts" — check both order-level and line-item-level wo_ids
      try {
        const woIds = new Set();
        if (item.raw.work_order_id) woIds.add(item.raw.work_order_id);
        if (item.woIds) item.woIds.forEach(w => woIds.add(w));
        // Also check line items
        if (item.lineItems) item.lineItems.forEach(li => { if (li.wo_id) woIds.add(li.wo_id); });
        for (const woId of woIds) {
          await supabase.from('work_orders').update({
            status: 'Awaiting Parts',
            updated_at: new Date().toISOString(),
            updated_by: fullName()
          }).eq('wo_id', woId);
        }
      } catch (woErr) { console.warn('Failed to update WO statuses:', woErr); }
      showToast('Order approved!', 'success');
      // Notify other components in same tab
      window.dispatchEvent(new CustomEvent('po-updated', { detail: { orderId: item.raw.order_id, action: 'approved' } }));
      fetchNotifications();
    } catch (e) { showToast('Error: ' + e.message, 'error'); }
    setActionLoading(null);
  };
  const rejectOrder = (item) => openReject(item, 'parts');

  // Time Entry Requests (NEW)
  const approveTime = async (item) => {
    setActionLoading(item.id);
    try {
      const req = item.raw;

      // 1. Look up user profile to get user_id
      let userId = req.user_id || null;
      let userEmail = req.user_email || '';
      let userDisplayName = req.user_name || 'Unknown';
      if (!userId && userEmail) {
        const profileData = mustData(await supabase
          .from('profiles')
          .select('user_id')
          .eq('email', userEmail)
          .maybeSingle(), 'profiles.select');
        if (profileData?.user_id) userId = profileData.user_id;
      }

      // 2. Generate time clock record ID via shared collision-safe helper
      // (RPC + drift sync + retry — see generateSafeTcId).
      const recordId = await generateSafeTcId();

      // 3. Build punch_in/punch_out from requested_date + start/end times.
      // Append 'Z' to match the app's local-as-UTC convention (same fix as approveTimeEdit).
      const punchIn = new Date(`${req.requested_date}T${req.start_time || '08:00:00'}Z`);
      const punchOut = req.end_time ? new Date(`${req.requested_date}T${req.end_time}Z`) : null;
      const totalHours = punchOut ? Math.round(((punchOut - punchIn) / 3600000) * 100) / 100 : (parseFloat(req.total_hours) || 0);

      // Week start (Monday)
      const day = punchIn.getDay();
      const mondayOffset = day === 0 ? -6 : 1 - day;
      const weekStart = new Date(punchIn);
      weekStart.setDate(punchIn.getDate() + mondayOffset);
      weekStart.setHours(0, 0, 0, 0);

      // 4. Insert time_clock record
      const { error: insertError } = assertWrite(
      await supabase.from('time_clock').insert({
        record_id: recordId,
        user_id: userId,
        user_name: userDisplayName,
        user_email: userEmail,
        class_id: req.class_id || '',
        course_id: req.course_id || '',
        punch_in: punchIn.toISOString(),
        punch_out: punchOut ? punchOut.toISOString() : null,
        total_hours: totalHours,
        status: punchOut ? 'Punched Out' : 'Punched In',
        week_start: weekStart.toISOString(),
        entry_type: req.entry_type || 'Class',
        description: req.reason || '',
        approval_status: 'Approved',
        approved_by: fullName(),
        approved_date: new Date().toISOString()
      }).select(),
      'time_clock.insert'
    );
      if (insertError) throw insertError;

      // 5. Mark the request as approved and link the time clock record
      await supabase.from('time_entry_requests').update({
        status: 'Approved',
        reviewed_by: fullName(),
        review_date: new Date().toISOString(),
        time_clock_record_id: recordId
      }).eq('request_id', req.request_id);

      showToast(`Time entry approved! Created ${recordId} (${totalHours}h)`, 'success');
      fetchNotifications();
    } catch (e) {
      console.error('approveTime error:', e);
      showToast('Error: ' + e.message, 'error');
    }
    setActionLoading(null);
  };

  // Time Entry EDIT Requests — update existing time_clock record
  const approveTimeEdit = async (item) => {
    setActionLoading(item.id);
    try {
      const req = item.raw;
      const tcRecordId = req.time_clock_record_id;
      if (!tcRecordId) throw new Error('No linked time clock record found');

      // Build new punch_in/punch_out from requested_date + start/end times.
      // Append 'Z' to match the app's local-as-UTC convention — times are stored
      // as-if UTC so they display correctly with getUTCHours(). Without 'Z', JS
      // parses as local time and toISOString() shifts by the CDT offset (+5h).
      const punchIn = new Date(`${req.requested_date}T${req.start_time || '08:00:00'}Z`);
      const punchOut = req.end_time ? new Date(`${req.requested_date}T${req.end_time}Z`) : null;
      const totalHours = punchOut ? Math.round(((punchOut - punchIn) / 3600000) * 100) / 100 : (parseFloat(req.total_hours) || 0);

      // Update the existing time_clock record with new times
      const { error: updateError } = assertWrite(
      await supabase.from('time_clock').update({
        punch_in: punchIn.toISOString(),
        punch_out: punchOut ? punchOut.toISOString() : null,
        total_hours: totalHours,
        status: punchOut ? 'Punched Out' : 'Punched In',
        description: `Edited: ${req.reason || ''}`,
        approval_status: 'Approved',
        approved_by: fullName(),
        approved_date: new Date().toISOString()
      }).eq('record_id', tcRecordId).select(),
      'time_clock.update'
    );
      if (updateError) throw updateError;

      // Mark the edit request as approved
      await supabase.from('time_entry_requests').update({
        status: 'Approved',
        reviewed_by: fullName(),
        review_date: new Date().toISOString()
      }).eq('request_id', req.request_id);

      // Audit log
      try {
        await supabase.from('audit_log').insert({
          user_email: profile.email,
          user_name: fullName(),
          action: 'Approve Time Edit',
          entity_type: 'Time Clock',
          entity_id: tcRecordId,
          details: `Approved edit for ${req.user_name}: ${req.start_time}–${req.end_time} (${totalHours}h). Reason: ${req.reason || 'N/A'}`
        });
      } catch {}

      const delta = item.editDetail ? item.editDetail.hoursDelta : 0;
      const deltaStr = delta > 0 ? `+${delta}` : `${delta}`;
      showToast(`Time edit approved! ${tcRecordId} updated (${deltaStr}h)`, 'success');
      fetchNotifications();
    } catch (e) {
      console.error('approveTimeEdit error:', e);
      showToast('Error: ' + e.message, 'error');
    }
    setActionLoading(null);
  };
  const openRejectTime = (item) => openReject(item, 'time');

  // Lab Change Requests
  const openLabApproveModal = (item) => {
    // Pre-check all additions and cancellations; instructor can uncheck any before confirming
    const adds = {};
    (item.labDetail?.addedKeys || []).forEach(k => { adds[k] = true; });
    const cancels = {};
    (item.labDetail?.cancelledKeys || []).forEach(k => { cancels[k] = true; });
    setLabApproveAdds(adds);
    setLabApproveCancels(cancels);
    setLabModal(item);
  };

  const confirmApproveLab = async () => {
    if (!labModal) return;
    setActionLoading(labModal.id);
    try {
      const req = labModal.raw;
      const courseId = req.course_id || req.class_id || '';
      const userEmail = req.user_email;
      const userName  = req.user_name || 'Unknown';
      // Make-up tags saved with the request (slot key → absence request id) so
      // approved slots keep their is_makeup flag — see useMakeupHours.js.
      const makeupTags = (req.makeup_tags && typeof req.makeup_tags === 'object') ? req.makeup_tags : {};

      const slotsToCancel = Object.entries(labApproveCancels).filter(([, v]) => v).map(([k]) => k);
      const slotsToAdd    = Object.entries(labApproveAdds).filter(([, v]) => v).map(([k]) => k);

      // 1. Cancel the approved cancellations
      for (const slotKey of slotsToCancel) {
        const [dateStr, hourStr] = (slotKey || '').split('_');
        if (!dateStr || !hourStr) continue;
        const targetDate = new Date(dateStr + 'T12:00:00');
        const hour = parseInt(hourStr);
        await supabase.from('lab_signup')
          .update({ status: 'Cancelled' })
          .eq('user_email', userEmail)
          .eq('date', targetDate.toISOString())
          .eq('start_time', `${String(hour).padStart(2, '0')}:00:00`)
          .eq('class_id', courseId)
          .neq('status', 'Cancelled');
      }

      // 2. Create signups for approved additions
      if (slotsToAdd.length > 0) {
        const maxRow = mustData(await supabase
          .from('lab_signup').select('signup_id')
          .order('signup_id', { ascending: false }).limit(1).maybeSingle(), 'lab_signup.select');
        let maxNum = 0;
        if (maxRow?.signup_id) {
          const num = parseInt(maxRow.signup_id.replace('SU', ''));
          if (!isNaN(num)) maxNum = num;
        }
        const rows = [];
        for (const slotKey of slotsToAdd) {
          const [dateStr, hourStr] = (slotKey || '').split('_');
          if (!dateStr || !hourStr) continue;
          const targetDate = new Date(dateStr + 'T12:00:00');
          const hour = parseInt(hourStr);
          const existing = mustData(await supabase.from('lab_signup').select('signup_id')
            .eq('user_email', userEmail).eq('date', targetDate.toISOString())
            .eq('start_time', `${String(hour).padStart(2, '0')}:00:00`)
            .neq('status', 'Cancelled').maybeSingle(), 'lab_signup.select');
          if (existing) continue;
          maxNum++;
          rows.push({
            signup_id: 'SU' + String(maxNum).padStart(6, '0'),
            user_id: null, user_name: userName, user_email: userEmail, class_id: courseId,
            date: targetDate.toISOString(),
            start_time: `${String(hour).padStart(2, '0')}:00:00`,
            end_time:   `${String(hour + 1).padStart(2, '0')}:00:00`,
            status: 'Confirmed', created_at: new Date().toISOString(),
            is_makeup: !!makeupTags[slotKey],
            makeup_request_id: makeupTags[slotKey] || null,
          });
        }
        if (rows.length > 0) {
          const { error: insertErr } = assertWrite(
      await supabase.from('lab_signup').insert(rows).select(),
      'lab_signup.insert'
    );
          if (insertErr) throw insertErr;
        }
      }

      // 3. Mark request as approved
      await supabase.from('lab_signup_requests')
        .update({ status: 'Approved', reviewed_by: fullName(), reviewed_date: new Date().toISOString() })
        .eq('request_id', req.request_id);

      showToast(
        `Lab change approved — ${slotsToAdd.length} slot(s) added, ${slotsToCancel.length} cancelled`,
        'success'
      );
      setLabModal(null);
      fetchNotifications();
    } catch (e) {
      console.error('confirmApproveLab error:', e);
      // The database refuses a second Confirmed sign-up for the same student
      // and hour. Held hours are skipped above, so this is a race (the student
      // or another instructor booked one a moment ago). The request is still
      // Pending — approving again will skip the hour that now exists.
      if (isUniqueViolation(e, LAB_SIGNUP_UNIQUE_HOUR)) {
        showToast('One of the requested hours was just booked for this student, so nothing was added. Approve again — it will skip that hour.', 'error');
      } else {
        showToast('Error: ' + e.message, 'error');
      }
    }
    setActionLoading(null);
  };

  const openRejectLab = (item) => openReject(item, 'lab');

  // Temp Access Requests
  const openApproveTempAccess = (item) => {
    const requestedDays = item.raw.days_requested || 3;
    setTempModal(item);
    setTempRole(item.raw.requested_role || 'Work Study');
    setTempDays(requestedDays);
    setTempDurationMode('days');
    setTempCustomDate('');
    setTempSemester(null);
    // Load the semester end so the instructor can approve through the end of
    // the semester. If the student asked for longer than a week (i.e. picked
    // "Rest of Semester"), pre-select that option once it arrives.
    fetchSemesterEnd()
      .then(sem => {
        setTempSemester(sem);
        if (sem && requestedDays > 7) {
          setTempDays(sem.daysLeft);
          setTempDurationMode('semester');
        }
      })
      .catch(e => console.warn('NotifBell: semester end lookup failed:', e.message));
    // For permission-type: pre-select all requested permissions
    if (item.raw.request_type === 'permissions') {
      const permMap = {};
      (item.raw.requested_permissions || []).forEach(p => { permMap[p.permission_id] = true; });
      setTempApprovePerms(permMap);
    } else {
      setTempApprovePerms({});
    }
  };
  // ── Temp access duration helpers ──
  const TEMP_FIXED_DAYS = [1, 2, 3, 5, 7];
  const TEMP_SEMESTER_VALUE = 'semester';

  const TEMP_CUSTOM_VALUE = 'custom';

  // Select value: 'semester' / 'custom' for those modes, otherwise the day count as a string.
  const tempDurationValue = tempDurationMode === 'semester' ? TEMP_SEMESTER_VALUE
    : tempDurationMode === 'custom' ? TEMP_CUSTOM_VALUE
    : String(tempDays);

  // Custom date bounds: tomorrow through semester end (or one year out during a break).
  const tempCustomMin = (() => { const d = new Date(); d.setDate(d.getDate() + 1); return localTodayStr(d); })();
  const tempCustomMax = tempSemester
    ? localTodayStr(tempSemester.endDate)
    : (() => { const d = new Date(); d.setFullYear(d.getFullYear() + 1); return localTodayStr(d); })();
  // Parsed custom date ({ endDate, daysLeft, label } or null when empty/past/today)
  const tempCustomInfo = tempDurationMode === 'custom' ? semesterInfoFromEndStr(tempCustomDate) : null;
  const tempCustomError = tempDurationMode !== 'custom' ? ''
    : !tempCustomDate ? 'Choose an end date.'
    : !tempCustomInfo ? 'End date must be after today.'
    : tempCustomDate > tempCustomMax ? `End date cannot be after ${tempSemester ? `the semester end (${tempSemester.label})` : 'one year from today'}.`
    : '';
  const tempDurationInvalid = tempDurationMode === 'custom' && !!tempCustomError;

  const handleTempDurationChange = (value) => {
    if (value === TEMP_SEMESTER_VALUE && tempSemester) {
      setTempDurationMode('semester');
      setTempDays(tempSemester.daysLeft);
      return;
    }
    if (value === TEMP_CUSTOM_VALUE) {
      setTempDurationMode('custom');
      return;
    }
    const n = parseInt(value, 10);
    if (!Number.isNaN(n) && n > 0) {
      setTempDurationMode('days');
      setTempDays(n);
    }
  };

  // Option list: fixed durations, then Rest of Semester (when in session), then an
  // "As requested" fallback so the select never displays a value it does not hold
  // (a controlled <select> with a value that matches no option silently shows the first option).
  const renderTempDurationOptions = () => {
    const opts = TEMP_FIXED_DAYS.map(d => (
      <option key={d} value={String(d)}>{d === 7 ? '1 week' : `${d} day${d !== 1 ? 's' : ''}`}</option>
    ));
    if (tempSemester) {
      opts.push(<option key={TEMP_SEMESTER_VALUE} value={TEMP_SEMESTER_VALUE}>Rest of Semester ({tempSemester.label})</option>);
    }
    opts.push(<option key={TEMP_CUSTOM_VALUE} value={TEMP_CUSTOM_VALUE}>Custom end date…</option>);
    const currentIsFixed = TEMP_FIXED_DAYS.includes(tempDays);
    if (tempDurationMode === 'days' && !currentIsFixed) {
      opts.push(<option key={`custom-${tempDays}`} value={String(tempDays)}>As requested ({tempDays} days)</option>);
    }
    return opts;
  };

  // Date picker shown under the duration select when "Custom end date…" is chosen.
  // idSuffix keeps ids unique between the permissions and role variants of the modal.
  const renderTempCustomDate = (idSuffix) => {
    if (tempDurationMode !== 'custom') return null;
    const inputId = `nb-fld-custom-date-${idSuffix}`;
    const hintId = `${inputId}-hint`;
    const errId = `${inputId}-err`;
    return (
      <div style={{ marginTop: 8 }}>
        <label htmlFor={inputId} className="nbell-label">Access ends on</label>
        <input
          id={inputId}
          type="date"
          className="nbell-select"
          value={tempCustomDate}
          min={tempCustomMin}
          max={tempCustomMax}
          required
          aria-required="true"
          aria-invalid={tempCustomError ? 'true' : 'false'}
          aria-describedby={tempCustomError ? `${hintId} ${errId}` : hintId}
          onChange={e => setTempCustomDate(e.target.value)}
        />
        <p id={hintId} style={{ fontSize: '0.75rem', color: '#868e96', margin: '4px 0 0' }}>
          Access expires at 11:59 PM on this date{tempSemester ? ` (no later than ${tempSemester.label})` : ''}.
          {tempCustomInfo && !tempCustomError ? ` That is ${tempCustomInfo.daysLeft} day${tempCustomInfo.daysLeft !== 1 ? 's' : ''} from today.` : ''}
        </p>
        <p id={errId} role="alert" aria-live="polite" style={{ fontSize: '0.78rem', color: '#c92a2a', margin: '4px 0 0', minHeight: tempCustomError ? undefined : 0 }}>
          {tempCustomError}
        </p>
      </div>
    );
  };

  const confirmApproveTempAccess = async () => {
    const item = tempModal; if (!item) return;
    if (tempDurationInvalid) { showToast(tempCustomError, 'error'); return; }
    setTempModal(null); setActionLoading(item.id);
    try {
      const req = item.raw;
      // "Rest of Semester" and custom dates expire at 11:59:59 PM local on that
      // day; fixed durations expire now + N days. expiry_date is true UTC (compared
      // against new Date() by usePermissions/AppLayout), so toISOString() is correct here.
      const useSemester = tempDurationMode === 'semester' && tempSemester?.endDate;
      const useCustom = tempDurationMode === 'custom' && tempCustomInfo?.endDate;
      const expiry = useSemester ? semesterEndExpiry(tempSemester.endDate)
        : useCustom ? semesterEndExpiry(tempCustomInfo.endDate)
        : (() => { const d = new Date(); d.setDate(d.getDate() + tempDays); return d; })();
      const approvedDays = useCustom ? tempCustomInfo.daysLeft : tempDays;
      const durationText = useSemester ? `through ${tempSemester.label}`
        : useCustom ? `through ${tempCustomInfo.label}`
        : `for ${tempDays} day${tempDays !== 1 ? 's' : ''}`;
      const isPermType = req.request_type === 'permissions';
      const approvedPerms = isPermType
        ? (req.requested_permissions || []).filter(p => tempApprovePerms[p.permission_id])
        : null;

      // One RPC, one transaction: marks the request Active and (role-type only)
      // elevates profiles.role. Either both land or neither does. The function
      // requires an instructor caller, refuses non-Pending requests, and derives
      // reviewed_by from the caller's profile. See 20260908_approve_temp_access_rpc.sql.
      const updated = mustData(await supabase.rpc('approve_temp_access_request', {
        p_request_id: req.request_id,
        p_approved_days: approvedDays,
        p_expiry_date: expiry.toISOString(),
        p_approved_role: isPermType ? null : tempRole,
        p_approved_permissions: isPermType ? approvedPerms : null,
      }), 'approve_temp_access_request');
      if (!updated || updated.status !== 'Active') {
        throw new Error('Approval did not go through — the request was not marked Active');
      }

      if (isPermType) {
        showToast(`Granted ${approvedPerms.length} permission${approvedPerms.length !== 1 ? 's' : ''} to ${req.user_name} ${durationText}!`, 'success');
      } else {
        showToast(`Approved ${req.user_name} as ${tempRole} ${durationText}!`, 'success');
      }
      fetchNotifications();
    } catch (e) { showToast('Error: ' + e.message, 'error'); }
    setActionLoading(null);
  };
  const rejectTempAccess = (item) => openReject(item, 'temp');

  // ── Reject with reason — every bell reject type lands here ─────────────────
  // 1. Save the reason on the request (row-count validated — RLS fails silently).
  // 2. Tell the requester why: bell notification + email + audit log, via the
  //    same sendRejectionNotification() the Time Cards / Work Orders / Users /
  //    Purchase Orders pages use. A notification failure never undoes the reject.
  const MIN_REJECT_REASON = 5;
  const fmtDay = (d) => {
    if (!d) return '';
    const dt = new Date(String(d).slice(0, 10) + 'T00:00:00');
    return Number.isNaN(dt.getTime()) ? String(d) : dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  };
  const expectRows = (res, label) => {
    if (res?.error) throw res.error;
    if (!res?.data || res.data.length === 0) {
      throw new Error(`${label} was not updated — it may already have been reviewed, or you may not have permission.`);
    }
  };
  const confirmRejectWithReason = async () => {
    if (!rejectModal || rejectSaving) return;
    const reason = rejectReason.trim();
    if (reason.length < MIN_REJECT_REASON) {
      setRejectError(`Please enter a reason of at least ${MIN_REJECT_REASON} characters so the student knows why.`);
      return;
    }
    const item = rejectModal;
    const req = item.raw || {};
    const now = new Date().toISOString();
    setRejectSaving(true); setRejectError(''); setActionLoading(item.id);
    // { recipientEmail, recipientName, requestType, requestId, extraDetails } — null = nobody to tell
    let notice = null;
    let noRecipientMsg = '';
    try {
      switch (item.rejectType) {
        case 'time': {
          expectRows(await supabase.from('time_entry_requests').update({
            status: 'Rejected',
            rejection_reason: reason,
            reviewed_by: fullName(),
            review_date: now,
          }).eq('request_id', req.request_id).select(), 'The time entry request');
          const cls = req.course_id || req.class_id || '';
          notice = {
            recipientEmail: req.user_email,
            recipientName: req.user_name || req.user_email,
            requestType: 'Time Entry Request',
            requestId: req.request_id,
            extraDetails: `Request details: ${req.entry_type || 'Time'} entry${cls ? ` for ${cls}` : ''}${req.requested_date ? ` on ${fmtDay(req.requested_date)}` : ''}`,
          };
          break;
        }
        case 'lab': {
          expectRows(await supabase.from('lab_signup_requests').update({
            status: 'Rejected',
            reviewed_by: fullName(),
            reviewed_date: now,
            review_notes: reason,
          }).eq('request_id', req.request_id).select(), 'The lab schedule change request');
          const cls = req.course_id || req.class_id || '';
          notice = {
            recipientEmail: req.user_email,
            recipientName: req.user_name || req.user_email,
            requestType: 'Lab Signup Request',
            requestId: req.request_id,
            extraDetails: `Week of ${req.week_start ? fmtDay(req.week_start) : 'unknown week'}${cls ? ` (${cls})` : ''}`,
          };
          break;
        }
        case 'access': {
          expectRows(await supabase.from('access_requests').update({
            status: 'Rejected',
            processed_by: fullName(),
            processed_date: now,
            notes: reason,
          }).eq('request_id', req.request_id).select(), 'The account request');
          notice = {
            recipientEmail: req.email,
            recipientName: `${req.first_name || ''} ${req.last_name || ''}`.trim() || req.email,
            requestType: 'Access Request',
            requestId: req.request_id,
          };
          break;
        }
        case 'wo': {
          expectRows(await supabase.from('work_order_requests').update({
            status: 'Rejected',
            rejection_reason: reason,
            processed_by: fullName(),
            processed_date: now,
          }).eq('request_id', req.request_id).select(), 'The work order request');
          notice = {
            recipientEmail: req.email,
            recipientName: req.name || req.created_by || req.email,
            requestType: 'Work Order Request',
            requestId: req.request_id,
            extraDetails: req.asset_name
              ? `Asset: ${req.asset_name}\nDescription: ${req.description || ''}`
              : (req.description || ''),
          };
          if (!req.email) noRecipientMsg = 'This request has no email on file, so nobody was notified.';
          break;
        }
        case 'parts': {
          // Mirrors usePurchaseOrders.rejectOrder(): release the "on order" flag on
          // linked inventory parts unless another open PO still covers them.
          const orderId = req.order_id;
          try {
            const lines = mustData(await supabase.from('order_line_items')
              .select('inventory_part_id').eq('order_id', orderId), 'order_line_items.select');
            const partIds = [...new Set((lines || []).map(l => l.inventory_part_id).filter(Boolean))];
            for (const partId of partIds) {
              const other = mustData(await supabase.from('order_line_items')
                .select('order_id').eq('inventory_part_id', partId).neq('order_id', orderId).limit(1), 'order_line_items.select');
              let hasOtherActive = false;
              if (other && other.length > 0) {
                const otherOrder = mustData(await supabase.from('orders')
                  .select('status').eq('order_id', other[0].order_id).single(), 'orders.select');
                hasOtherActive = otherOrder && !['Received', 'Cancelled', 'Rejected'].includes(otherOrder.status);
              }
              if (!hasOtherActive) {
                await supabase.from('inventory').update({ order_date: null }).eq('part_id', partId);
              }
            }
          } catch (invErr) {
            console.warn('Inventory order-date cleanup failed (non-fatal):', invErr.message);
          }
          const notes = req.notes ? `${req.notes} | Rejection: ${reason}` : `Rejection: ${reason}`;
          expectRows(await supabase.from('orders').update({
            status: 'Rejected',
            approved_by: uName(),
            approved_date: now,
            notes,
          }).eq('order_id', orderId).select(), 'The purchase order');
          window.dispatchEvent(new CustomEvent('po-updated', { detail: { orderId, action: 'rejected' } }));
          // orders stores only the "First L." name — resolve it to an email the
          // same way PurchaseOrdersPage does.
          let creatorEmail = '';
          if (req.ordered_by) {
            try {
              const firstName = (req.ordered_by || '').split(' ')[0] || '';
              const people = mustData(await supabase.from('profiles')
                .select('email, first_name, last_name').ilike('first_name', firstName)
                .eq('status', 'Active').limit(5), 'profiles.select');
              const match = (people || []).find(p => `${p.first_name} ${(p.last_name || '').charAt(0)}.` === req.ordered_by);
              creatorEmail = match?.email || '';
            } catch (lookupErr) {
              console.warn('PO creator lookup failed:', lookupErr.message);
            }
          }
          if (creatorEmail) {
            notice = {
              recipientEmail: creatorEmail,
              recipientName: req.ordered_by,
              requestType: 'Purchase Order',
              requestId: orderId,
              extraDetails: `Vendor: ${req.vendor_name || req.other_vendor || ''}`,
            };
          } else {
            noRecipientMsg = `Couldn't find an account for "${req.ordered_by || 'the requester'}", so nobody was notified.`;
          }
          break;
        }
        case 'temp': {
          // temp_access_requests timestamps are REAL UTC (Convention B), so
          // toISOString() is correct here. Pending-only so a reject can't land
          // on a request another instructor already approved.
          const base = { status: 'Rejected', reviewed_by: fullName(), review_date: now };
          let res = await supabase.from('temp_access_requests')
            .update({ ...base, review_notes: reason })
            .eq('request_id', req.request_id).eq('status', 'Pending').select();
          if (res.error && /review_notes/i.test(res.error.message || '')) {
            // Column not added yet (see 20260924_temp_access_review_notes.sql) —
            // still reject; the reason goes out in the notification.
            console.warn('temp_access_requests.review_notes missing — rejecting without storing the reason');
            res = await supabase.from('temp_access_requests')
              .update(base).eq('request_id', req.request_id).eq('status', 'Pending').select();
          }
          expectRows(res, 'The temporary access request');
          const isPermType = req.request_type === 'permissions';
          const permCount = (req.requested_permissions || []).length;
          notice = {
            recipientEmail: req.user_email,
            recipientName: req.user_name || req.user_email,
            requestType: 'Temp Access Request',
            requestId: req.request_id,
            extraDetails: isPermType
              ? `Requested: ${permCount} permission${permCount !== 1 ? 's' : ''} ${tempDurationLabel(req)}`
              : `Requested: ${req.requested_role || 'role'} access ${tempDurationLabel(req)}`,
          };
          break;
        }
        default:
          throw new Error('Unknown request type');
      }

      // The reject is saved — close the dialog, then notify.
      setRejectModal(null);
      setRejectReason('');
      let sent = false;
      if (notice?.recipientEmail) {
        sent = await sendRejectionNotification({ ...notice, reason });
      }
      if (sent) {
        showToast('Rejected — the student has been notified with your reason', 'info');
      } else if (noRecipientMsg) {
        showToast(`Rejected. ${noRecipientMsg}`, 'info', 6000);
      } else {
        showToast('Rejected, but the notification did not go out — please let them know directly.', 'error', 7000);
      }
      fetchNotifications();
    } catch (e) {
      // Keep the dialog open so the reason isn't lost; the error is announced
      // by the dialog's live region.
      setRejectError(e?.message || 'Reject failed. Please try again.');
    } finally {
      setRejectSaving(false);
      setActionLoading(null);
    }
  };

  // Help Request — Acknowledge
  const acknowledgeHelp = async (item) => {
    setActionLoading(item.id);
    try {
      const req = item.raw;
      const expiresAt = new Date();
      expiresAt.setMinutes(expiresAt.getMinutes() + 30);

      await supabase.from('help_requests').update({
        status: 'acknowledged',
        acknowledged_at: new Date().toISOString(),
        acknowledged_by: fullName(),
        expires_at: expiresAt.toISOString(),
      }).eq('request_id', req.request_id);

      // Audit log
      try {
        await supabase.from('audit_log').insert({
          user_email: profile.email,
          user_name: fullName(),
          action: 'Acknowledge Help Request',
          entity_type: 'Help Request',
          entity_id: req.request_id,
          details: `Acknowledged help request from ${req.user_name}`
        });
      } catch {}

      const locLabel = req.location ? ` in Room ${req.location}` : '';
      showToast(`Acknowledged — ${req.user_name}${locLabel} notified!`, 'success');
      fetchNotifications();
    } catch (e) {
      console.error('acknowledgeHelp error:', e);
      showToast('Error: ' + e.message, 'error');
    }
    setActionLoading(null);
  };

  // Help Request — Dismiss (clear without going to student)
  const dismissHelp = async (item) => {
    setActionLoading(item.id);
    try {
      await supabase.from('help_requests').update({
        status: 'cancelled',
      }).eq('request_id', item.raw.request_id);
      showToast('Help request dismissed', 'info');
      fetchNotifications();
    } catch (e) {
      showToast('Error: ' + e.message, 'error');
    }
    setActionLoading(null);
  };

  // ── RENDER ──
  const count = items.length;

  const formatTime = (d) => { if (!d) return ''; const m = Math.floor((Date.now() - new Date(d).getTime()) / 60000); if (m < 1) return 'Just now'; if (m < 60) return `${m}m ago`; const h = Math.floor(m / 60); if (h < 24) return `${h}h ago`; return `${Math.floor(h / 24)}d ago`; };

  const typeLabels = {
    access: 'ACCESS REQUEST', wo: 'WO REQUEST', parts: 'PARTS ORDER',
    time: 'TIME ENTRY REQUEST', time_edit: 'TIME EDIT REQUEST',
    lab: 'LAB CHANGE', temp: 'TEMP ROLE ACCESS', temp_perm: 'TEMP PERMISSIONS',
    // volunteer_punch removed — time clock punches are auto-approved
    announcement: 'ANNOUNCEMENT',
    student_message: 'STUDENT MESSAGE',
    wo_assignment: 'WORK ORDER ASSIGNED',
    wo_due_reminder: 'WORK ORDER DUE SOON',
    ip_released: 'IP ADDRESS RELEASED',
    suggestion_new: 'NEW SUGGESTION',
    suggestion_update: 'SUGGESTION UPDATE',
    help: 'NEEDS HELP',
    netchg: 'NETWORK CHANGE',
    absence: 'ABSENCE REQUEST',
    pending_ack: 'AWAITING YOUR SIGNATURE',
  };

  // Navigate to announcements without marking read — InboxTab marks read on expand
  const viewAnnouncement = () => {
    setOpen(false);
    navigate('/announcements');
  };

  // Mark a WO assignment notification read and navigate to work orders
  const viewWOAssignment = async (item) => {
    setOpen(false);
    try {
      await supabase.from('announcements').update({ read: true }).eq('id', item.raw.id);
    } catch {}
    navigate('/work-orders');
  };

  // ip_released: mark read and open the Network Map (where they can get a new
  // address). The full message stays in the Inbox.
  const viewIpReleased = async (item) => {
    setOpen(false);
    try {
      await supabase.from('announcements').update({ read: true }).eq('id', item.raw.id);
    } catch {}
    navigate('/network-map');
  };

  // Suggestion Box notices: mark read and open the Suggestion Box on the
  // right section ('all' for viewers, 'mine' for the author of a named one).
  const viewSuggestion = async (item, view) => {
    setOpen(false);
    try {
      await supabase.from('announcements').update({ read: true }).eq('id', item.raw.id);
    } catch {}
    navigate('/suggestion-box', { state: { view } });
  };

  // Navigate to the Network Map page so the instructor can review pending changes.
  // Approve/Reject lives on the Network Map page (existing UI), so this is view-only.
  const viewNetworkChange = () => {
    setOpen(false);
    navigate('/network-map');
  };

  // Navigate to the Absence / Late Request page so the instructor can review pending
  // requests. Approve (deduction decision) / Reject live on that page, so this
  // is view-only — same pattern as viewNetworkChange.
  const viewAbsenceRequest = () => {
    setOpen(false);
    navigate('/absence-requests');
  };

  const renderActions = (item) => {
    const disabled = actionLoading === item.id;
    switch (item.type) {
      case 'access': return (<><button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => approveAccess(item)}><span className="material-icons" aria-hidden="true">check</span>Approve</button><button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => rejectAccess(item)}><span className="material-icons" aria-hidden="true">close</span>Reject</button></>);
      case 'wo': return (<><button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" style={{ background: '#228be6' }} disabled={disabled} onClick={() => reviewWO(item)} aria-label={`Review work order request ${item.raw?.request_id || ''} on the Work Orders page`}><span className="material-icons" aria-hidden="true">assignment</span>Review &amp; Approve</button><button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => rejectWO(item)}><span className="material-icons" aria-hidden="true">close</span>Reject</button></>);
      case 'parts': return (<><button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => approveOrder(item)}><span className="material-icons" aria-hidden="true">check</span>Approve</button><button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => rejectOrder(item)}><span className="material-icons" aria-hidden="true">close</span>Reject</button></>);
      case 'time': return (<><button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => approveTime(item)}><span className="material-icons" aria-hidden="true">check</span>Approve</button><button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => openRejectTime(item)}><span className="material-icons" aria-hidden="true">close</span>Reject</button></>);
      case 'time_edit': return (<><button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => approveTimeEdit(item)}><span className="material-icons" aria-hidden="true">check</span>Approve Edit</button><button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => openRejectTime(item)}><span className="material-icons" aria-hidden="true">close</span>Reject</button></>);
      case 'lab': return (<><button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => openLabApproveModal(item)}><span className="material-icons" aria-hidden="true">rule</span>Review</button><button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => openRejectLab(item)}><span className="material-icons" aria-hidden="true">close</span>Reject</button></>);
      case 'temp': return (<><button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => openApproveTempAccess(item)}><span className="material-icons" aria-hidden="true">check</span>Approve</button><button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => rejectTempAccess(item)}><span className="material-icons" aria-hidden="true">close</span>Reject</button></>);
      case 'temp_perm': return (<><button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => openApproveTempAccess(item)}><span className="material-icons" aria-hidden="true">check</span>Review</button><button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => rejectTempAccess(item)}><span className="material-icons" aria-hidden="true">close</span>Reject</button></>);
      // volunteer_punch removed — time clock punches are auto-approved at punch time
      case 'announcement': return (<button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" onClick={() => viewAnnouncement(item)}><span className="material-icons" aria-hidden="true">visibility</span>View</button>);
      case 'student_message': return (<button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" style={{ background: '#10b981' }} onClick={() => viewAnnouncement(item)} aria-label={`View student message: ${item.title}`}><span className="material-icons" aria-hidden="true">forum</span>View &amp; Reply</button>);
      case 'wo_assignment': return (<button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" style={{ background: '#f59f00' }} onClick={() => viewWOAssignment(item)}><span className="material-icons" aria-hidden="true">assignment_ind</span>View WO</button>);
      case 'wo_due_reminder': return (<button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" style={{ background: '#b45309' }} onClick={() => viewWOAssignment(item)} aria-label={`View work orders coming due: ${item.title}`}><span className="material-icons" aria-hidden="true">schedule</span>View WO</button>);
      case 'ip_released': return (<><button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" style={{ background: '#b91c1c' }} onClick={() => viewIpReleased(item)} aria-label={`Open the Network Map: ${item.title}`}><span className="material-icons" aria-hidden="true">router</span>Network Map</button><button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" onClick={() => viewAnnouncement(item)} aria-label={`Read the full message: ${item.title}`}><span className="material-icons" aria-hidden="true">visibility</span>View</button></>);
      case 'suggestion_new': return (<button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" style={{ background: '#b45309' }} onClick={() => viewSuggestion(item, 'all')} aria-label={`Open the Suggestion Box: ${item.title}`}><span className="material-icons" aria-hidden="true">lightbulb</span>Open Suggestion Box</button>);
      case 'suggestion_update': return (<button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" style={{ background: '#7048e8' }} onClick={() => viewSuggestion(item, 'mine')} aria-label={`See your suggestions: ${item.title}`}><span className="material-icons" aria-hidden="true">tips_and_updates</span>See Reply</button>);
      case 'help': return (<><button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => acknowledgeHelp(item)}><span className="material-icons" aria-hidden="true">check</span>On My Way</button><button className="nbtn nbtn-secondary min-h-[44px]" disabled={disabled} onClick={() => dismissHelp(item)}><span className="material-icons" aria-hidden="true">close</span>Dismiss</button></>);
      case 'netchg': return (<button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" style={{ background: '#7c3aed' }} onClick={() => viewNetworkChange(item)} aria-label={`Review network change request for ${item.raw?.ip_address || 'device'} on the Network Map page`}><span className="material-icons" aria-hidden="true">router</span>Review on Network Map</button>);
      case 'absence': return (<button className="nbtn nbtn-view focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" style={{ background: '#f59f00' }} onClick={() => viewAbsenceRequest(item)} aria-label={`Review ${item.raw?.request_type === 'Late Submission' ? 'late submission' : 'absence'} request from ${item.raw?.user_name || item.raw?.user_email || 'student'} on the Absence / Late Request page`}><span className="material-icons" aria-hidden="true">event_busy</span>Review Request</button>);
      case 'pending_ack': return (<button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={disabled} onClick={() => setAckModalTarget(item.raw)} aria-label={`Sign for asset ${item.raw?.asset_name || item.raw?.asset_id}`}><span className="material-icons" aria-hidden="true">verified_user</span>Sign Now</button>);
      default: return null;
    }
  };

  return (
    <div ref={panelRef} style={{ position: 'relative' }}>
      {/* role=status + aria-live makes toasts audible to screen readers */}
      {toast && <div className={`nbell-toast nbell-toast-${toast.type}`} role="status" aria-live="polite">{toast.msg}</div>}

      {/* Bell Button */}
      <button
        className={`nbell-btn min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${hasNew ? 'has-new' : ''}`}
        onClick={() => { setOpen(!open); setHasNew(false); fetchNotifications(); }}
        aria-label={`Notifications${count > 0 ? `, ${count} pending` : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="notification-panel"
        title="Notifications"
      >
        <span className="material-icons" aria-hidden="true" style={{ fontSize: '1.3rem' }}>notifications</span>
        {count > 0 && <span className="nbell-count" aria-hidden="true">{count > 99 ? '99+' : count}</span>}
      </button>

      {/* Panel — non-modal popover (aria-modal=false): user can still interact with rest of page.
          The bell-button's aria-controls points here via id="notification-panel". */}
      {open && (
        <div id="notification-panel" className="nbell-panel" role="dialog" aria-modal="false" aria-labelledby="notification-panel-title">
          <div className="nbell-panel-header">
            <h4 id="notification-panel-title">Notifications</h4>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {count > 0 && <span className="nbell-badge">{count} pending</span>}
              {/* Push notification subscribe/unsubscribe toggle */}
              {isInstructor && pushStatus !== 'unsupported' && (
                <button
                  onClick={pushStatus === 'subscribed' ? unsubscribeFromPush : subscribeToPush}
                  disabled={pushStatus === 'loading' || pushStatus === 'blocked'}
                  aria-label={
                    pushStatus === 'subscribed' ? 'Disable push notifications to your phone'
                    : pushStatus === 'blocked' ? 'Push notifications blocked in browser settings'
                    : pushStatus === 'loading' ? 'Subscribing to push notifications'
                    : 'Enable push notifications to your phone'
                  }
                  aria-pressed={pushStatus === 'subscribed'}
                  title={
                    pushStatus === 'subscribed' ? 'Push notifications ON — tap to disable'
                    : pushStatus === 'blocked' ? 'Notifications blocked in browser settings'
                    : pushStatus === 'loading' ? 'Subscribing...'
                    : 'Enable push notifications to your phone'
                  }
                  style={{ minHeight: 44,
                    background: 'none', border: 'none', cursor: pushStatus === 'blocked' ? 'not-allowed' : 'pointer',
                    padding: '4px', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                    transition: 'background 0.2s',
                  }}
                >
                  <span className="material-icons" aria-hidden="true" style={{
                    fontSize: '1.2rem',
                    color: pushStatus === 'subscribed' ? '#40c057'
                      : pushStatus === 'blocked' ? '#fa5252'
                      : pushStatus === 'loading' ? '#fab005'
                      : '#adb5bd',
                  }}>
                    {pushStatus === 'subscribed' ? 'phone_android' : pushStatus === 'blocked' ? 'phone_disabled' : 'phone_android'}
                  </span>
                </button>
              )}
              {/* Send test push — super admin diagnostic. Pushes to every
                  subscribed instructor device via send-push and reports the
                  sent/expired/failed counts in the live-region toast. */}
              {canTestPush && (
                <button
                  type="button"
                  onClick={sendTestPush}
                  disabled={testPushSending}
                  aria-busy={testPushSending}
                  aria-label={testPushSending ? 'Sending test push notification' : 'Send test push notification to all subscribed devices'}
                  title={testPushSending ? 'Sending…' : 'Send test push to all subscribed devices'}
                  style={{ minHeight: 44, minWidth: 44,
                    background: 'none', border: 'none', cursor: testPushSending ? 'wait' : 'pointer',
                    padding: '4px', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                    transition: 'background 0.2s',
                  }}
                >
                  <span className="material-icons" aria-hidden="true" style={{
                    fontSize: '1.2rem',
                    color: testPushSending ? '#fab005' : '#228be6',
                  }}>
                    {testPushSending ? 'hourglass_top' : 'send'}
                  </span>
                </button>
              )}
            </div>
          </div>
          <div className="nbell-panel-body">
            {items.length === 0 ? (
              <div className="nbell-empty"><span className="material-icons" aria-hidden="true">notifications_none</span><p>No pending notifications</p></div>
            ) : items.map(item => {
              // Live countdown for pending acknowledgments — recomputed on every
              // render. The 30s tickNow effect drives the parent re-render so
              // the displayed minutes stay accurate without restarting fetches.
              let displaySubtitle = item.subtitle;
              if (item.type === 'pending_ack' && item.raw?.expires_at) {
                const cd = formatCountdown(item.raw.expires_at, Date.now());
                if (cd) {
                  const idPart = item.raw.asset_id ? `${item.raw.asset_id} · ` : '';
                  displaySubtitle = cd.expired
                    ? `${idPart}Expired`
                    : `${idPart}${cd.label} left to sign`;
                }
              }
              return (
              <div key={item.id} className="nbell-item">
                <div className="nbell-item-top">
                  <span className="material-icons nbell-item-icon" aria-hidden="true" style={{ color: item.color }}>{item.icon}</span>
                  <div className="nbell-item-content">
                    <div className="nbell-item-type" style={{ color: item.color }}>{typeLabels[item.type]}</div>
                    <div className="nbell-item-title">{item.title}</div>
                    <div className="nbell-item-sub">{displaySubtitle}</div>
                  </div>
                  <div className="nbell-item-time">{formatTime(item.date)}</div>
                </div>
                {/* Expanded PO detail */}
                {item.type === 'parts' && item.lineItems && item.lineItems.length > 0 && (
                  <div className="nbell-po-detail">
                    {item.woIds && item.woIds.length > 0 && item.woDescs && (
                      <div className="nbell-po-wos">
                        {item.woIds.map(woId => (
                          <div key={woId} className="nbell-po-wo-line">
                            <span className="nbell-po-wo-id">{woId}</span>
                            <span className="nbell-po-wo-desc">{item.woDescs[woId] || ''}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="nbell-po-items">
                      {item.lineItems.map((li, idx) => (
                        <div key={idx} className="nbell-po-line">
                          <span className="nbell-po-qty">{li.quantity}x</span>
                          <span className="nbell-po-desc">{li.description}{li.part_number ? ` (${li.part_number})` : ''}</span>
                          <span className="nbell-po-price">${parseFloat(li.subtotal || 0).toFixed(2)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {/* Expanded Lab Change detail — diff view */}
                {item.type === 'lab' && item.labDetail && (
                  <div className="nbell-po-detail" style={{ fontSize: '0.72rem' }}>
                    {/* Week progress */}
                    {item.labDetail.requiredHours > 0 && (
                      <div style={{ marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span style={{ color: '#495057', fontWeight: 600, fontSize: '0.68rem' }}>Week Progress:</span>
                        <div style={{ flex: 1, height: '6px', background: '#e9ecef', borderRadius: '4px', overflow: 'hidden' }}>
                          <div style={{
                            height: '100%', borderRadius: '4px', transition: 'width 0.3s',
                            background: item.labDetail.weekSignupCount >= item.labDetail.requiredHours ? '#40c057' : '#e64980',
                            width: `${Math.min(100, (item.labDetail.weekSignupCount / item.labDetail.requiredHours) * 100)}%`,
                          }} />
                        </div>
                        <span style={{
                          fontWeight: 700, fontSize: '0.68rem', whiteSpace: 'nowrap',
                          color: item.labDetail.weekSignupCount >= item.labDetail.requiredHours ? '#2f9e44' : '#c92a2a',
                        }}>
                          {item.labDetail.weekSignupCount}/{item.labDetail.requiredHours} hr{item.labDetail.requiredHours !== 1 ? 's' : ''}
                          {item.labDetail.weekSignupCount >= item.labDetail.requiredHours ? ' ✓' : ` (${Math.round((item.labDetail.requiredHours - item.labDetail.weekSignupCount) * 100) / 100} short)`}
                          {item.labDetail.closureLabel ? ` · adjusted: ${item.labDetail.closureLabel}` : ''}
                        </span>
                      </div>
                    )}
                    {/* Reason */}
                    {item.labDetail.reason && (
                      <div style={{ marginBottom: '8px', padding: '4px 8px', background: '#fff3cd', borderRadius: '4px', color: '#664d03' }}>
                        <strong>Reason:</strong> {item.labDetail.reason}
                      </div>
                    )}
                    {/* Summary badge row */}
                    <div style={{ display: 'flex', gap: '5px', marginBottom: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.62rem', color: '#868e96', textTransform: 'uppercase', fontWeight: 600, marginRight: '2px' }}>Changes:</span>
                      {item.labDetail.cancelledSlots.length > 0 && (
                        <span style={{ padding: '1px 7px', background: '#ffe3e3', color: '#c92a2a', borderRadius: '4px', fontWeight: 700, fontSize: '0.68rem' }}>
                          −{item.labDetail.cancelledSlots.length} cancelled
                        </span>
                      )}
                      {item.labDetail.addedSlots.length > 0 && (
                        <span style={{ padding: '1px 7px', background: '#d3f9d8', color: '#2f9e44', borderRadius: '4px', fontWeight: 700, fontSize: '0.68rem' }}>
                          +{item.labDetail.addedSlots.length} added
                        </span>
                      )}
                      {item.labDetail.addedConflicts?.some(Boolean) && (
                        <span style={{ padding: '1px 7px', background: '#fff3cd', color: '#e67700', borderRadius: '4px', fontWeight: 700, fontSize: '0.68rem' }}>
                          ⚠ {item.labDetail.addedConflicts.filter(Boolean).length} full slot{item.labDetail.addedConflicts.filter(Boolean).length !== 1 ? 's' : ''}
                        </span>
                      )}
                      {item.labDetail.keptSlots.length > 0 && (
                        <span style={{ padding: '1px 7px', background: '#e9ecef', color: '#495057', borderRadius: '4px', fontWeight: 700, fontSize: '0.68rem' }}>
                          {item.labDetail.keptSlots.length} unchanged
                        </span>
                      )}
                      {item.labDetail.cancelledSlots.length === 0 && item.labDetail.addedSlots.length === 0 && (
                        <span style={{ fontSize: '0.68rem', color: '#868e96', fontStyle: 'italic' }}>No net changes detected</span>
                      )}
                    </div>
                    {/* Cancelling */}
                    {item.labDetail.cancelledSlots.length > 0 && (
                      <div style={{ marginBottom: '6px' }}>
                        <div style={{ fontWeight: 600, color: '#c92a2a', fontSize: '0.64rem', textTransform: 'uppercase', marginBottom: '3px', letterSpacing: '0.03em' }}>
                          ✕ Cancelling
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px' }}>
                          {item.labDetail.cancelledSlots.map((s, i) => (
                            <span key={i} style={{ padding: '2px 6px', background: '#ffe3e3', border: '1px solid #ffa8a8', borderRadius: '3px', fontSize: '0.68rem', color: '#c92a2a', textDecoration: 'line-through' }}>{s}</span>
                          ))}
                        </div>
                      </div>
                    )}
                    {/* Adding */}
                    {item.labDetail.addedSlots.length > 0 && (
                      <div style={{ marginBottom: '6px' }}>
                        <div style={{ fontWeight: 600, color: '#2f9e44', fontSize: '0.64rem', textTransform: 'uppercase', marginBottom: '3px', letterSpacing: '0.03em' }}>
                          + Adding
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px' }}>
                          {item.labDetail.addedSlots.map((s, i) => (
                            <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', padding: '2px 6px', background: item.labDetail.addedConflicts?.[i] ? '#fff9db' : '#d3f9d8', border: `1px solid ${item.labDetail.addedConflicts?.[i] ? '#ffd43b' : '#8ce99a'}`, borderRadius: '3px', fontSize: '0.68rem', color: item.labDetail.addedConflicts?.[i] ? '#e67700' : '#2f9e44' }}>
                              {s}
                              {item.labDetail.addedConflicts?.[i] && <span title="Slot is currently full" style={{ fontSize: '0.6rem', fontWeight: 700, background: '#e67700', color: '#fff', padding: '0 3px', borderRadius: '2px', lineHeight: '1.4' }}>FULL</span>}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {/* Keeping */}
                    {item.labDetail.keptSlots.length > 0 && (
                      <div>
                        <div style={{ fontWeight: 600, color: '#868e96', fontSize: '0.64rem', textTransform: 'uppercase', marginBottom: '3px', letterSpacing: '0.03em' }}>
                          ↔ Keeping
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px' }}>
                          {item.labDetail.keptSlots.map((s, i) => (
                            <span key={i} style={{ padding: '2px 6px', background: '#f1f3f5', border: '1px solid #dee2e6', borderRadius: '3px', fontSize: '0.68rem', color: '#868e96' }}>{s}</span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {/* Expanded Time Entry Request detail */}
                {item.type === 'time' && item.timeDetail && (
                  <div className="nbell-po-detail" style={{ fontSize: '0.72rem' }}>
                    <div style={{ display: 'flex', gap: '12px', marginBottom: '4px', flexWrap: 'wrap' }}>
                      <span><strong>Class:</strong> {item.timeDetail.courseId}</span>
                      <span><strong>Date:</strong> {item.timeDetail.date}</span>
                      <span><strong>Hours:</strong> {item.timeDetail.totalHours}h</span>
                    </div>
                    <div style={{ marginBottom: '4px' }}>
                      <span><strong>Time:</strong> {item.timeDetail.startTime} – {item.timeDetail.endTime}</span>
                    </div>
                    {item.timeDetail.reason && (
                      <div style={{ padding: '4px 8px', background: '#f3f0ff', borderRadius: '4px', color: '#5f3dc4' }}>
                        <strong>Reason:</strong> {item.timeDetail.reason}
                      </div>
                    )}
                  </div>
                )}
                {/* Expanded Time EDIT Request detail — before/after comparison */}
                {item.type === 'time_edit' && item.editDetail && (
                  <div className="nbell-po-detail" style={{ fontSize: '0.72rem' }}>
                    <div style={{ display: 'flex', gap: '12px', marginBottom: '6px', flexWrap: 'wrap' }}>
                      <span><strong>Class:</strong> {item.editDetail.courseId}</span>
                      <span><strong>Date:</strong> {item.editDetail.date}</span>
                      <span style={{ fontSize: '0.65rem', color: '#868e96' }}>{item.editDetail.recordId}</span>
                    </div>
                    {/* Before / After comparison */}
                    <div style={{ display: 'flex', gap: '8px', marginBottom: '6px' }}>
                      <div style={{ flex: 1, padding: '6px 8px', background: '#f8f9fa', borderRadius: '4px', border: '1px solid #dee2e6' }}>
                        <div style={{ fontWeight: 600, color: '#868e96', fontSize: '0.6rem', textTransform: 'uppercase', marginBottom: '3px' }}>Current</div>
                        <div>{item.editDetail.origStartTime} – {item.editDetail.origEndTime}</div>
                        <div style={{ fontWeight: 600 }}>{item.editDetail.origHours}h</div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', color: '#868e96', fontSize: '1rem' }}>→</div>
                      <div style={{ flex: 1, padding: '6px 8px', background: '#fff4e6', borderRadius: '4px', border: '1px solid #e8590c' }}>
                        <div style={{ fontWeight: 600, color: '#e8590c', fontSize: '0.6rem', textTransform: 'uppercase', marginBottom: '3px' }}>Proposed</div>
                        <div>{item.editDetail.newStartTime} – {item.editDetail.newEndTime}</div>
                        <div style={{ fontWeight: 600 }}>{item.editDetail.newHours}h
                          <span style={{
                            marginLeft: '4px',
                            fontSize: '0.65rem',
                            color: item.editDetail.hoursDelta > 0 ? '#2b8a3e' : item.editDetail.hoursDelta < 0 ? '#e03131' : '#868e96'
                          }}>
                            ({item.editDetail.hoursDelta > 0 ? '+' : ''}{item.editDetail.hoursDelta}h)
                          </span>
                        </div>
                      </div>
                    </div>
                    {item.editDetail.reason && (
                      <div style={{ padding: '4px 8px', background: '#fff4e6', borderRadius: '4px', color: '#e8590c' }}>
                        <strong>Reason:</strong> {item.editDetail.reason}
                      </div>
                    )}
                  </div>
                )}
                {/* Temp Permission Request detail */}
                {item.type === 'temp_perm' && item.raw?.requested_permissions && (
                  <div className="nbell-po-detail" style={{ fontSize: '0.72rem' }}>
                    {item.raw.reason && (
                      <div style={{ marginBottom: '6px', padding: '4px 8px', background: '#f3e8ff', borderRadius: '4px', color: '#7c3aed' }}>
                        <strong>Reason:</strong> {item.raw.reason}
                      </div>
                    )}
                    <div style={{ fontWeight: 600, color: '#7c3aed', fontSize: '0.65rem', textTransform: 'uppercase', marginBottom: '4px' }}>
                      Requested Permissions ({item.raw.requested_permissions.length})
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px' }}>
                      {item.raw.requested_permissions.map((p, i) => (
                        <span key={i} style={{ padding: '2px 6px', background: '#f3e8ff', borderRadius: '3px', fontSize: '0.65rem', color: '#5f3dc4' }}>
                          {p.page}: {p.feature.replace(/_/g, ' ')}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {/* Temp Role Request reason */}
                {item.type === 'temp' && item.raw?.reason && (
                  <div className="nbell-po-detail" style={{ fontSize: '0.72rem' }}>
                    <div style={{ padding: '4px 8px', background: '#fff9db', borderRadius: '4px', color: '#664d03' }}>
                      <strong>Reason:</strong> {item.raw.reason}
                    </div>
                  </div>
                )}
                <div className="nbell-item-actions">{renderActions(item)}</div>
              </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Approve Access Role Modal */}
      {roleModal && (
        <div className="nbell-modal-overlay" onClick={e => e.target === e.currentTarget && setRoleModal(null)}>
          <div className="nbell-modal" ref={roleDialogRef} role="dialog" aria-modal="true" aria-labelledby="role-modal-title">
            <div className="nbell-modal-header"><h4 id="role-modal-title"><span className="material-icons" aria-hidden="true" style={{ color: '#40c057' }}>person_add</span> Approve Access</h4><button className="nbell-modal-close" aria-label="Close" onClick={() => setRoleModal(null)}>&times;</button></div>
            <div className="nbell-modal-body">
              <p>Approve <strong>{roleModal.raw?.first_name} {roleModal.raw?.last_name}</strong> ({roleModal.raw?.email})?</p>
              <label className="nbell-label" htmlFor="role-modal-select">Assign Role</label>
              <select id="role-modal-select" className="nbell-select" value={selectedRole} onChange={e => setSelectedRole(e.target.value)}>
                <option value="Student">Student</option><option value="Work Study">Work Study</option><option value="Instructor">Instructor</option>
              </select>
            </div>
            <div className="nbell-modal-footer">
              <button className="nbtn nbtn-secondary min-h-[44px]" onClick={() => setRoleModal(null)}>Cancel</button>
              <button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" onClick={confirmApproveAccess}><span className="material-icons" aria-hidden="true">check</span>Approve as {selectedRole}</button>
            </div>
          </div>
        </div>
      )}

      {/* Approve Temp Access Modal */}
      {tempModal && (
        <div className="nbell-modal-overlay" onClick={e => e.target === e.currentTarget && setTempModal(null)}>
          <div className="nbell-modal" ref={tempDialogRef} role="dialog" aria-modal="true" aria-labelledby="temp-modal-title" style={{ maxWidth: tempModal.raw?.request_type === 'permissions' ? 520 : 420 }}>
            <div className="nbell-modal-header">
              <h4 id="temp-modal-title">
                <span className="material-icons" aria-hidden="true" style={{ color: tempModal.raw?.request_type === 'permissions' ? '#7c3aed' : '#f59f00' }}>
                  {tempModal.raw?.request_type === 'permissions' ? 'tune' : 'vpn_key'}
                </span>
                {tempModal.raw?.request_type === 'permissions' ? ' Approve Permissions' : ' Approve Temp Access'}
              </h4>
              <button className="nbell-modal-close" aria-label="Close" onClick={() => setTempModal(null)}>&times;</button>
            </div>
            <div className="nbell-modal-body" style={{ maxHeight: 400, overflowY: 'auto' }}>
              {tempModal.raw?.request_type === 'permissions' ? (
                <>
                  <p><strong>{tempModal.raw?.user_name}</strong> requests {(tempModal.raw?.requested_permissions || []).length} specific permission(s) {tempDurationLabel(tempModal.raw)}.</p>
                  {tempModal.raw?.reason && <p style={{ fontSize: '0.85rem', color: '#868e96', fontStyle: 'italic' }}>Reason: {tempModal.raw.reason}</p>}
                  <label htmlFor="nb-fld-duration-days-1" className="nbell-label">Duration</label>
                  <select id="nb-fld-duration-days-1" className="nbell-select" value={tempDurationValue} onChange={e => handleTempDurationChange(e.target.value)}>
                    {renderTempDurationOptions()}
                  </select>
                  {renderTempCustomDate('1')}
                  <label className="nbell-label">Permissions to Grant</label>
                  <p style={{ fontSize: '0.78rem', color: '#868e96', margin: '0 0 8px' }}>Uncheck any you don't want to approve.</p>
                  <div style={{ border: '1px solid #e9ecef', borderRadius: 8, overflow: 'hidden' }}>
                    {(tempModal.raw?.requested_permissions || []).map((p, i) => {
                      const checked = !!tempApprovePerms[p.permission_id];
                      return (
                        <div key={i} onClick={() => setTempApprovePerms(prev => {
                          const next = { ...prev };
                          if (next[p.permission_id]) delete next[p.permission_id]; else next[p.permission_id] = true;
                          return next;
                        })} style={{
                          display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px',
                          borderBottom: i < (tempModal.raw.requested_permissions.length - 1) ? '1px solid #f1f3f5' : 'none',
                          cursor: 'pointer', background: checked ? '#f3e8ff' : 'white',
                          transition: 'background 0.15s',
                        }}>
                          <input type="checkbox" checked={checked} aria-label={`Approve ${p.page} ${p.feature.replace(/_/g, ' ')}`} onChange={() => setTempApprovePerms(prev => { const next = { ...prev }; if (next[p.permission_id]) delete next[p.permission_id]; else next[p.permission_id] = true; return next })} onClick={e => e.stopPropagation()} style={{ width: 20, height: 20, accentColor: '#7c3aed', cursor: 'pointer' }} />
                          <div style={{ flex: 1 }}>
                            <div style={{ fontSize: '0.82rem', fontWeight: 500, color: '#1a1a2e' }}>
                              <span style={{ color: '#7c3aed', fontSize: '0.72rem', fontWeight: 600 }}>{p.page}</span>
                              {' — '}
                              {p.feature.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}
                            </div>
                            {p.description && <div style={{ fontSize: '0.7rem', color: '#868e96' }}>{p.description}</div>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ marginTop: 8, fontSize: '0.78rem', color: '#495057' }}>
                    <strong>{Object.keys(tempApprovePerms).length}</strong> of {(tempModal.raw?.requested_permissions || []).length} selected
                  </div>
                </>
              ) : (
                <>
                  <p><strong>{tempModal.raw?.user_name}</strong> requests {tempModal.raw?.requested_role} access {tempDurationLabel(tempModal.raw)}.</p>
                  {tempModal.raw?.reason && <p style={{ fontSize: '0.85rem', color: '#868e96', fontStyle: 'italic' }}>Reason: {tempModal.raw.reason}</p>}
                  <label htmlFor="nb-fld-approved-role-2" className="nbell-label">Approved Role</label>
                  <select id="nb-fld-approved-role-2" className="nbell-select" value={tempRole} onChange={e => setTempRole(e.target.value)}>
                    <option value="Work Study">Work Study</option><option value="Instructor">Instructor</option>
                  </select>
                  <label htmlFor="nb-fld-duration-days-3" className="nbell-label">Duration</label>
                  <select id="nb-fld-duration-days-3" className="nbell-select" value={tempDurationValue} onChange={e => handleTempDurationChange(e.target.value)}>
                    {renderTempDurationOptions()}
                  </select>
                  {renderTempCustomDate('3')}
                </>
              )}
            </div>
            <div className="nbell-modal-footer">
              <button className="nbtn nbtn-secondary min-h-[44px]" onClick={() => setTempModal(null)}>Cancel</button>
              <button
                className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]"
                onClick={confirmApproveTempAccess}
                disabled={tempDurationInvalid || (tempModal.raw?.request_type === 'permissions' && Object.keys(tempApprovePerms).length === 0)}
              >
                <span className="material-icons" aria-hidden="true">check</span>
                {tempModal.raw?.request_type === 'permissions'
                  ? `Approve ${Object.keys(tempApprovePerms).length} Permission${Object.keys(tempApprovePerms).length !== 1 ? 's' : ''}`
                  : 'Approve'
                }
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Lab Partial-Approval Modal */}
      {labModal && (() => {
        const detail = labModal.labDetail || {};
        const approvedAddCount    = Object.values(labApproveAdds).filter(Boolean).length;
        const approvedCancelCount = Object.values(labApproveCancels).filter(Boolean).length;
        const totalApproved = approvedAddCount + approvedCancelCount;
        return (
          <div className="nbell-modal-overlay" onClick={e => e.target === e.currentTarget && setLabModal(null)}>
            <div className="nbell-modal" ref={labDialogRef} role="dialog" aria-modal="true" aria-labelledby="lab-modal-title" style={{ maxWidth: 480 }}>
              <div className="nbell-modal-header">
                <h4 id="lab-modal-title"><span className="material-icons" aria-hidden="true" style={{ color: '#e64980' }}>science</span> Review Lab Change</h4>
                <button className="nbell-modal-close" aria-label="Close" onClick={() => setLabModal(null)}>&times;</button>
              </div>

              <div className="nbell-modal-body" style={{ maxHeight: 440, overflowY: 'auto', paddingBottom: 8 }}>
                {/* Student + week context */}
                <p style={{ margin: '0 0 4px', fontSize: '0.9rem' }}>
                  <strong>{labModal.raw?.user_name}</strong> — {labModal.raw?.course_id}
                </p>
                <p style={{ margin: '0 0 10px', fontSize: '0.82rem', color: '#868e96' }}>
                  Week of {labModal.raw?.week_start}
                  {detail.requiredHours > 0 && (
                    <span style={{ marginLeft: 10, fontWeight: 600, color: detail.weekSignupCount >= detail.requiredHours ? '#2f9e44' : '#c92a2a' }}>
                      · {detail.weekSignupCount}/{detail.requiredHours} hr{detail.requiredHours !== 1 ? 's' : ''} this week
                      {detail.weekSignupCount >= detail.requiredHours ? ' ✓' : ` (${Math.round((detail.requiredHours - detail.weekSignupCount) * 100) / 100} short)`}
                      {detail.closureLabel ? ` · adjusted: ${detail.closureLabel}` : ''}
                    </span>
                  )}
                </p>

                {/* Reason */}
                {detail.reason && (
                  <div style={{ marginBottom: 12, padding: '6px 10px', background: '#fff3cd', borderRadius: 6, fontSize: '0.82rem', color: '#664d03' }}>
                    <strong>Reason:</strong> {detail.reason}
                  </div>
                )}

                {/* Cancellations */}
                {(detail.cancelledKeys || []).length > 0 && (
                  <div style={{ marginBottom: 14 }}>
                    <div style={{ fontWeight: 700, fontSize: '0.75rem', color: '#c92a2a', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 6 }}>
                      ✕ Cancellations — uncheck to keep
                    </div>
                    <div style={{ border: '1px solid #ffa8a8', borderRadius: 8, overflow: 'hidden' }}>
                      {(detail.cancelledKeys || []).map((key, i) => {
                        const checked = !!labApproveCancels[key];
                        return (
                          <div key={i} onClick={() => setLabApproveCancels(prev => ({ ...prev, [key]: !prev[key] }))}
                            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', cursor: 'pointer',
                              background: checked ? '#fff5f5' : '#fff', borderBottom: i < (detail.cancelledKeys.length - 1) ? '1px solid #ffe3e3' : 'none', transition: 'background 0.15s' }}>
                            <input type="checkbox" checked={checked} aria-label={`Approve cancellation ${key}`} onChange={() => setLabApproveCancels(prev => ({ ...prev, [key]: !prev[key] }))} onClick={e => e.stopPropagation()} style={{ width: 14, height: 14, accentColor: '#fa5252', cursor: 'pointer' }} />
                            <span style={{ fontSize: '0.82rem', color: checked ? '#c92a2a' : '#868e96', textDecoration: checked ? 'line-through' : 'none', flex: 1 }}>
                              {detail.cancelledSlots?.[i] || key}
                            </span>
                            {!checked && <span style={{ fontSize: '0.68rem', color: '#868e96', fontStyle: 'italic' }}>will keep</span>}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Additions */}
                {(detail.addedKeys || []).length > 0 && (
                  <div style={{ marginBottom: 6 }}>
                    <div style={{ fontWeight: 700, fontSize: '0.75rem', color: '#2f9e44', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 6 }}>
                      + Additions — uncheck to deny
                    </div>
                    <div style={{ border: '1px solid #8ce99a', borderRadius: 8, overflow: 'hidden' }}>
                      {(detail.addedKeys || []).map((key, i) => {
                        const checked = !!labApproveAdds[key];
                        const isConflict = detail.addedConflicts?.[i];
                        return (
                          <div key={i} onClick={() => setLabApproveAdds(prev => ({ ...prev, [key]: !prev[key] }))}
                            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', cursor: 'pointer',
                              background: checked ? (isConflict ? '#fff9db' : '#f4fce3') : '#fff',
                              borderBottom: i < (detail.addedKeys.length - 1) ? '1px solid #d3f9d8' : 'none', transition: 'background 0.15s' }}>
                            <input type="checkbox" checked={checked} aria-label={`Approve addition ${key}`} onChange={() => setLabApproveAdds(prev => ({ ...prev, [key]: !prev[key] }))} onClick={e => e.stopPropagation()} style={{ width: 14, height: 14, accentColor: '#40c057', cursor: 'pointer' }} />
                            <span style={{ fontSize: '0.82rem', color: checked ? (isConflict ? '#e67700' : '#2f9e44') : '#868e96', flex: 1 }}>
                              {detail.addedSlots?.[i] || key}
                            </span>
                            {isConflict && (
                              <span style={{ fontSize: '0.65rem', fontWeight: 700, background: '#e67700', color: '#fff', padding: '1px 5px', borderRadius: 3 }}>FULL</span>
                            )}
                            {!checked && <span style={{ fontSize: '0.68rem', color: '#868e96', fontStyle: 'italic' }}>denied</span>}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Kept slots — informational only */}
                {(detail.keptSlots || []).length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <div style={{ fontWeight: 600, fontSize: '0.68rem', color: '#868e96', textTransform: 'uppercase', marginBottom: 4 }}>↔ Unchanged slots (no action needed)</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
                      {detail.keptSlots.map((s, i) => (
                        <span key={i} style={{ padding: '2px 6px', background: '#f1f3f5', border: '1px solid #dee2e6', borderRadius: 3, fontSize: '0.68rem', color: '#868e96' }}>{s}</span>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="nbell-modal-footer" style={{ flexWrap: 'wrap', gap: 8 }}>
                <button className="nbtn nbtn-secondary min-h-[44px]" onClick={() => setLabModal(null)}>Cancel</button>
                <button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" onClick={() => { setLabModal(null); openRejectLab(labModal); }}>
                  <span className="material-icons" aria-hidden="true">close</span>Reject All
                </button>
                <button className="nbtn nbtn-approve focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={totalApproved === 0 || actionLoading === labModal.id}
                  onClick={confirmApproveLab}>
                  <span className="material-icons" aria-hidden="true">check</span>
                  Approve {totalApproved > 0 ? `(${approvedCancelCount > 0 ? `−${approvedCancelCount}` : ''}${approvedCancelCount > 0 && approvedAddCount > 0 ? ' ' : ''}${approvedAddCount > 0 ? `+${approvedAddCount}` : ''})` : ''}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Reject with Reason Modal — used by every Reject button in the bell */}
      {rejectModal && (() => {
        const t = rejectModal.rejectType;
        const r = rejectModal.raw || {};
        const REJECT_COPY = {
          time:   { title: 'Reject Time Entry',           what: 'time entry request',            who: r.user_name,  placeholder: 'e.g., These hours are outside your scheduled lab time — please resubmit with the correct times.' },
          lab:    { title: 'Reject Lab Change',           what: 'lab schedule change',           who: r.user_name,  placeholder: 'e.g., Slots are fully booked, please choose different times.' },
          access: { title: 'Reject Account Request',      what: 'account registration request',  who: `${r.first_name || ''} ${r.last_name || ''}`.trim() || r.email, placeholder: 'e.g., Please register with your SCTCC student email address.' },
          wo:     { title: 'Reject Work Order Request',   what: 'work order request',            who: r.name || r.created_by || r.email, placeholder: 'e.g., This is already covered by an open work order.' },
          parts:  { title: 'Reject Purchase Order',       what: 'purchase order',                who: r.ordered_by, placeholder: 'e.g., We have these parts in stock — check cabinet B.' },
          temp:   { title: 'Reject Temporary Access',     what: 'temporary access request',      who: r.user_name || r.user_email, placeholder: 'e.g., Please complete the safety training before requesting this access.' },
        };
        const copy = REJECT_COPY[t] || { title: 'Reject Request', what: 'request', who: '', placeholder: 'Enter reason...' };
        const tooShort = rejectReason.trim().length < MIN_REJECT_REASON;
        return (
          <div className="nbell-modal-overlay" onClick={e => e.target === e.currentTarget && closeRejectModal()}>
            <div className="nbell-modal" ref={rejectDialogRef} role="dialog" aria-modal="true" aria-labelledby="reject-modal-title" aria-describedby="reject-modal-desc" aria-busy={rejectSaving}>
              <div className="nbell-modal-header"><h4 id="reject-modal-title"><span className="material-icons" aria-hidden="true" style={{ color: '#fa5252' }}>close</span> {copy.title}</h4><button className="nbell-modal-close min-h-[44px] min-w-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" aria-label="Close" disabled={rejectSaving} onClick={closeRejectModal}>&times;</button></div>
              <div className="nbell-modal-body">
                <p id="reject-modal-desc">
                  Tell {copy.who ? <strong>{copy.who}</strong> : 'the requester'} why this {copy.what} is being rejected.
                  Your reason is sent to them as a notification and an email, and is saved with the request.
                </p>
                <label className="nbell-label" htmlFor="reject-modal-reason">Reason <span style={{ color: '#fa5252' }} aria-hidden="true">*</span><span className="sr-only"> required</span></label>
                <textarea
                  id="reject-modal-reason"
                  className="nbell-select focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                  rows={3}
                  required
                  aria-required="true"
                  aria-invalid={!!rejectError}
                  aria-describedby="reject-modal-hint reject-modal-error"
                  maxLength={1000}
                  disabled={rejectSaving}
                  style={{ resize: 'vertical', fontFamily: 'inherit' }}
                  placeholder={copy.placeholder}
                  value={rejectReason}
                  onChange={e => { setRejectReason(e.target.value); if (rejectError) setRejectError(''); }}
                />
                <p id="reject-modal-hint" style={{ fontSize: '0.78rem', color: '#495057', margin: '4px 0 0' }}>
                  At least {MIN_REJECT_REASON} characters. {rejectReason.trim().length}/1000
                </p>
                <div id="reject-modal-error" role="alert" aria-live="assertive" style={{ color: '#c92a2a', fontSize: '0.85rem', marginTop: rejectError ? 6 : 0 }}>
                  {rejectError}
                </div>
                <span className="sr-only" role="status" aria-live="polite">{rejectSaving ? 'Rejecting and notifying…' : ''}</span>
              </div>
              <div className="nbell-modal-footer">
                <button className="nbtn nbtn-secondary min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1" disabled={rejectSaving} onClick={closeRejectModal}>Cancel</button>
                <button className="nbtn nbtn-reject focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" disabled={rejectSaving || tooShort} aria-disabled={rejectSaving || tooShort} onClick={confirmRejectWithReason}>
                  <span className="material-icons" aria-hidden="true">{rejectSaving ? 'hourglass_empty' : 'close'}</span>
                  {rejectSaving ? 'Rejecting…' : 'Reject & Notify'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Pending Asset-Checkout Acknowledgment Modal — student e-signature flow.
          Opened from the bell's "Sign Now" button. Closes itself on success;
          realtime listener removes the row from the bell list automatically. */}
      {ackModalTarget && (
        <PendingAcknowledgmentModal
          isOpen={!!ackModalTarget}
          onClose={() => setAckModalTarget(null)}
          checkout={ackModalTarget}
          userName={ackModalTarget.user_name || (profile ? `${profile.first_name || ''} ${profile.last_name || ''}`.trim() : '')}
          onAcknowledged={() => { setAckModalTarget(null); fetchPendingAcknowledgments(); }}
          onDeclined={() => { setAckModalTarget(null); fetchPendingAcknowledgments(); }}
        />
      )}
    </div>
  );
}
