import React, { useEffect, useRef, useState, useCallback } from 'react';
import { api } from '../api';
import { useAuth } from '../context/AuthContext';
import { Icon, CallTimer, RoomTitle, Avatar, formatRoomDate } from './roomUi';

// STUN finds the public address; TURN relays media when a direct path can't be
// established (different networks, symmetric NAT, mobile data, restrictive
// firewalls). Without a working TURN relay those pairs connect signaling but no
// video frames flow — the remote tile stays black. The real list (with TURN
// credentials) comes from the server's /api/ice-servers; this is the fallback.
// (The old public openrelay.metered.ca relay is gone — its DNS is black-holed.)
const FALLBACK_ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

// Placeholder shown over a remote tile while that person has no live video
// (camera off / unavailable, or media not flowing yet).
const makeCover = (name) => {
  const cover = document.createElement('div');
  cover.className = 'vr-tile-cover';
  const av = document.createElement('span');
  av.className = 'vr-avatar vr-avatar-lg vr-ring-1';
  av.textContent = name?.trim()?.[0]?.toUpperCase() || '?';
  const status = document.createElement('span');
  status.className = 'vr-tile-status';
  cover.append(av, status);
  return cover;
};

export default function VideoRoom({ session, onLeave }) {
  const { user } = useAuth();
  const [participants, setParticipants] = useState([]);
  const [isMuted, setIsMuted] = useState(false);
  const [isVideoOff, setIsVideoOff] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [error, setError] = useState('');
  const [debug, setDebug] = useState({});
  const [localVideoOn, setLocalVideoOn] = useState(false);
  const [videoProvider, setVideoProvider] = useState('');
  const [zoomStatus, setZoomStatus] = useState(null);

  const setPeerDebug = (userId, patch) =>
    setDebug((d) => ({ ...d, [userId]: { ...d[userId], ...patch } }));

  const localVideoRef = useRef(null);
  const localStreamRef = useRef(null);
  const peersRef = useRef({});
  const pollingRef = useRef(null);
  const lastIdRef = useRef(0);
  const remoteVideosRef = useRef({});
  const pendingCandidatesRef = useRef({});
  const namesRef = useRef({}); // remote user id -> display name, for tile labels
  const stageRef = useRef(null);
  const iceServersRef = useRef(FALLBACK_ICE_SERVERS);
  const [hasTurn, setHasTurn] = useState(null);
  // remote user id -> { video: MediaStreamTrack|null, camOn: bool, conn: string, restarts: n }
  const remoteStateRef = useRef({});

  const infoRef = useRef({}); // remote user id -> { name, role } from their join

  const addParticipant = (userId) => {
    const info = infoRef.current[userId] || { name: namesRef.current[userId] || 'Participant' };
    setParticipants((prev) => (prev.find((p) => p.id === userId)
      ? prev
      : [...prev, { id: userId, name: info.name, role: info.role }]));
  };

  const remoteState = (userId) => (remoteStateRef.current[userId] ||= { video: null, camOn: true, conn: 'new', restarts: 0 });

  // Build (once) the tile for a remote peer: video + placeholder cover + name.
  // Created as soon as we start connecting, so a peer whose media never arrives
  // shows a named placeholder with a status instead of a bare black box.
  const ensureTile = (userId) => {
    let videoEl = remoteVideosRef.current[userId];
    if (videoEl) return videoEl;
    const container = document.getElementById('remote-videos');
    if (!container) return null;
    const tile = document.createElement('div');
    tile.className = 'vr-tile';
    tile.id = `tile-${userId}`;
    videoEl = document.createElement('video');
    videoEl.autoplay = true;
    videoEl.playsInline = true;
    videoEl.className = 'remote-video';
    videoEl.id = `video-${userId}`;
    const label = document.createElement('span');
    label.className = 'vr-tile-name';
    label.textContent = namesRef.current[userId] || 'Participant';
    tile.append(videoEl, makeCover(namesRef.current[userId]), label);
    container.appendChild(tile);
    remoteVideosRef.current[userId] = videoEl;
    updateCover(userId);
    return videoEl;
  };

  // Show the placeholder unless video is actually flowing, with a reason.
  const updateCover = (userId) => {
    const tile = document.getElementById(`tile-${userId}`);
    if (!tile) return;
    const cover = tile.querySelector('.vr-tile-cover');
    const status = tile.querySelector('.vr-tile-status');
    const st = remoteState(userId);
    let text = '';
    if (st.conn === 'failed') text = 'Connection failed — network is blocking video';
    else if (st.conn !== 'connected') text = 'Connecting…';
    else if (!st.camOn) text = 'Camera off';
    else if (!st.video) text = 'No camera';
    else if (st.video.muted) text = 'Waiting for video…';
    if (cover) cover.style.display = text ? '' : 'none';
    if (status) status.textContent = text;
  };

  const sendOffer = async (pc, remoteUserId, opts) => {
    const offer = await pc.createOffer(opts);
    await pc.setLocalDescription(offer);
    api.sendSignal({
      session_id: session.session_id,
      type: 'offer',
      to_user_id: remoteUserId,
      payload: JSON.stringify(offer),
    });
  };

  // ICE candidates can arrive before the remote description is set. Adding one
  // then throws and the candidate is lost, which can leave the connection unable
  // to find a working path (black tile). Buffer until the description is ready.
  const flushCandidates = async (pc, userId) => {
    const queued = pendingCandidatesRef.current[userId];
    if (!queued) return;
    delete pendingCandidatesRef.current[userId];
    for (const c of queued) {
      try { await pc.addIceCandidate(c); } catch {}
    }
  };

  const createPeerConnection = useCallback((remoteUserId) => {
    if (peersRef.current[remoteUserId]) return peersRef.current[remoteUserId];

    const pc = new RTCPeerConnection({ iceServers: iceServersRef.current });
    remoteState(remoteUserId).conn = 'new';
    // The tile is built once the peer's SDP arrives (see handleSignal), not
    // here: joins are replayed from history, including people who closed the
    // tab without a 'leave', and those would otherwise sit as "Connecting…".

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        api.sendSignal({
          session_id: session.session_id,
          type: 'ice-candidate',
          to_user_id: remoteUserId,
          payload: JSON.stringify(e.candidate),
        });
      }
    };

    pc.ontrack = (e) => {
      const track = e.track;
      console.log('[VideoRoom] ontrack', remoteUserId, track.kind,
        'enabled=', track.enabled, 'muted=', track.muted, 'state=', track.readyState,
        'streams=', e.streams.length);
      setPeerDebug(remoteUserId, { [`${track.kind}Track`]: track.muted ? 'muted' : 'live' });

      const videoEl = ensureTile(remoteUserId);
      if (!videoEl) return;
      // A stream with only an audio track still needs the element to play it.
      const stream = e.streams[0] || new MediaStream([track]);
      if (videoEl.srcObject !== stream) videoEl.srcObject = stream;
      videoEl.play?.().catch(() => {});
      if (track.kind === 'video') remoteState(remoteUserId).video = track;
      updateCover(remoteUserId);
      // The track often arrives "muted" (no frames yet) and unmutes once media
      // actually flows — re-kick playback then so the tile doesn't stay black.
      track.onunmute = () => {
        setPeerDebug(remoteUserId, { [`${track.kind}Track`]: 'live' });
        videoEl.play?.().catch(() => {});
        updateCover(remoteUserId);
      };
      track.onmute = () => {
        setPeerDebug(remoteUserId, { [`${track.kind}Track`]: 'muted' });
        updateCover(remoteUserId);
      };
    };

    pc.oniceconnectionstatechange = () => {
      console.log('[VideoRoom] iceState', remoteUserId, pc.iceConnectionState);
      setPeerDebug(remoteUserId, { ice: pc.iceConnectionState });
    };

    pc.onconnectionstatechange = () => {
      console.log('[VideoRoom] connState', remoteUserId, pc.connectionState);
      setPeerDebug(remoteUserId, { conn: pc.connectionState });
      const st = remoteState(remoteUserId);
      st.conn = pc.connectionState;
      updateCover(remoteUserId);
      if (pc.connectionState === 'connected') st.restarts = 0;
      // 'disconnected' is frequently transient (especially via TURN) and can
      // recover on its own. On 'failed', try an ICE restart (the offering side
      // drives it) a few times before giving up — tearing the peer down just
      // left an empty slot and never recovered.
      if (pc.connectionState === 'failed' && user.id > remoteUserId && st.restarts < 3) {
        st.restarts += 1;
        pc.restartIce?.();
        sendOffer(pc, remoteUserId, { iceRestart: true }).catch(() => {});
      }
    };

    // Add local tracks
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => {
        pc.addTrack(track, localStreamRef.current);
      });
    }

    // Always negotiate BOTH audio and video, even when this peer has no
    // camera/mic. Common case: two browsers on one machine fight over a single
    // webcam, so the second one's getUserMedia fails and it joins with no video
    // track. Without a video transceiver its SDP offer carries no video m-line,
    // so it can neither send NOR RECEIVE the other side's video — both tiles
    // stay black. A recvonly transceiver keeps the m-line present so a
    // media-less participant can still see/hear everyone else.
    const localKinds = new Set(
      (localStreamRef.current?.getTracks() || []).map((t) => t.kind)
    );
    if (!localKinds.has('video')) pc.addTransceiver('video', { direction: 'recvonly' });
    if (!localKinds.has('audio')) pc.addTransceiver('audio', { direction: 'recvonly' });

    peersRef.current[remoteUserId] = pc;
    return pc;
  }, [session, user]);

  const removePeer = (userId) => {
    const pc = peersRef.current[userId];
    if (pc) {
      pc.close();
      delete peersRef.current[userId];
    }
    const videoEl = remoteVideosRef.current[userId];
    if (videoEl) {
      (videoEl.closest('.vr-tile') || videoEl).remove();
      delete remoteVideosRef.current[userId];
    }
    delete pendingCandidatesRef.current[userId];
    delete remoteStateRef.current[userId];
    setParticipants((prev) => prev.filter((p) => p.id !== userId));
  };

  const handleSignal = useCallback(async (signal) => {
    const { from_user_id, type, payload } = signal;

    if (type === 'join') {
      const info = JSON.parse(payload);
      // A join for a peer we already hold a connection to means they refreshed
      // or rejoined — tear the stale connection down so we renegotiate cleanly
      // against their new RTCPeerConnection instead of reusing a dead one.
      if (peersRef.current[from_user_id]) removePeer(from_user_id);
      delete remoteStateRef.current[from_user_id]; // fresh join: camera starts on
      namesRef.current[from_user_id] = info.name;
      infoRef.current[from_user_id] = info;
      addParticipant(from_user_id);

      // Both peers receive each other's "join", so initiation must be
      // deterministic — only the higher user id creates the offer. Otherwise
      // both sides offer at once (glare) and negotiation fails, leaving the
      // remote tile black. The lower id just prepares the connection to answer.
      const pc = createPeerConnection(from_user_id);
      if (user.id > from_user_id) await sendOffer(pc, from_user_id);
    }

    // Broadcast camera on/off. A disabled camera track still sends (black)
    // frames, so the receiver can't tell from the track alone.
    if (type === 'media') {
      try {
        const m = JSON.parse(payload);
        if (typeof m.video === 'boolean') remoteState(from_user_id).camOn = m.video;
        updateCover(from_user_id);
      } catch {}
    }

    if (type === 'offer') {
      addParticipant(from_user_id); // may have been dropped as a no-show
      const pc = createPeerConnection(from_user_id);
      await pc.setRemoteDescription(JSON.parse(payload));
      ensureTile(from_user_id);
      await flushCandidates(pc, from_user_id);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      api.sendSignal({
        session_id: session.session_id,
        type: 'answer',
        to_user_id: from_user_id,
        payload: JSON.stringify(answer),
      });
    }

    if (type === 'answer') {
      const pc = peersRef.current[from_user_id];
      if (pc) {
        await pc.setRemoteDescription(JSON.parse(payload));
        ensureTile(from_user_id);
        await flushCandidates(pc, from_user_id);
      }
    }

    if (type === 'ice-candidate') {
      const candidate = JSON.parse(payload);
      const pc = peersRef.current[from_user_id];
      if (pc && pc.remoteDescription && pc.remoteDescription.type) {
        try { await pc.addIceCandidate(candidate); } catch {}
      } else {
        // Remote description not set yet — queue until it is.
        (pendingCandidatesRef.current[from_user_id] ||= []).push(candidate);
      }
    }

    if (type === 'leave') {
      removePeer(from_user_id);
    }
  }, [session, createPeerConnection, user]);

  useEffect(() => {
    api.getAppSettings().then((s) => {
      const provider = s.video_provider || 'webrtc';
      setVideoProvider(provider);
      if (provider === 'zoom') {
        api.getZoomStatus().then(setZoomStatus).catch(() => setZoomStatus({ connected: false, error: 'status unavailable' }));
      }
    }).catch(() => {});
  }, []);

  // Warn before the browser tab/window is closed or reloaded while in a class.
  useEffect(() => {
    const onBeforeUnload = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  useEffect(() => {
    let mounted = true;

    const init = async () => {
      // TURN credentials come from the server; without TURN, peers that can't
      // reach each other directly will see a placeholder instead of video.
      try {
        const ice = await api.getIceServers();
        if (Array.isArray(ice?.iceServers) && ice.iceServers.length) iceServersRef.current = ice.iceServers;
        if (mounted) setHasTurn(!!ice?.turn);
      } catch {
        if (mounted) setHasTurn(false);
      }

      // Try to get camera+mic, fallback gracefully
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        localStreamRef.current = stream;
        if (localVideoRef.current) localVideoRef.current.srcObject = stream;
        setLocalVideoOn(stream.getVideoTracks().length > 0);
      } catch {
        // Try audio only
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
          localStreamRef.current = stream;
          setIsVideoOff(true);
          setError('Camera unavailable. Joined with audio only.');
        } catch {
          // No media at all — join as viewer
          setIsVideoOff(true);
          setIsMuted(true);
          setError('Camera/microphone unavailable. Joined as viewer.');
        }
      }

      // Always start polling for signals regardless of media access
      const poll = async () => {
        if (!mounted) return;
        try {
          const signals = await api.pollSignals(session.session_id, lastIdRef.current);
          if (signals.length > 0) {
            lastIdRef.current = Math.max(...signals.map((s) => s.id));
            for (const sig of signals) {
              await handleSignal(sig);
            }
          }
        } catch {}
        if (mounted) {
          pollingRef.current = setTimeout(poll, 2000);
        }
      };
      poll();
    };

    init();

    return () => {
      mounted = false;
      clearTimeout(pollingRef.current);
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      Object.values(peersRef.current).forEach((pc) => pc.close());
      peersRef.current = {};
    };
  }, [session, handleSignal]);

  const toggleMute = () => {
    const audioTrack = localStreamRef.current?.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.enabled = !audioTrack.enabled;
      setIsMuted(!audioTrack.enabled);
    }
  };

  const toggleVideo = () => {
    const videoTrack = localStreamRef.current?.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.enabled = !videoTrack.enabled;
      setIsVideoOff(!videoTrack.enabled);
      api.sendSignal({
        session_id: session.session_id,
        type: 'media',
        payload: JSON.stringify({ video: videoTrack.enabled }),
      }).catch(() => {});
    }
  };

  const toggleScreenShare = async () => {
    if (isScreenSharing) {
      const videoTrack = localStreamRef.current?.getVideoTracks()[0];
      if (videoTrack) videoTrack.stop();
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true });
        const newTrack = stream.getVideoTracks()[0];
        localStreamRef.current.removeTrack(localStreamRef.current.getVideoTracks()[0]);
        localStreamRef.current.addTrack(newTrack);
        if (localVideoRef.current) localVideoRef.current.srcObject = localStreamRef.current;
        Object.values(peersRef.current).forEach((pc) => {
          const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
          if (sender) sender.replaceTrack(newTrack);
        });
      } catch {}
      setIsScreenSharing(false);
    } else {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        window.alert('Screen sharing is not supported on phones or tablets: mobile browsers do not let a web page capture the screen.\n\nTo share your screen, join this class from a laptop or desktop computer.');
        return;
      }
      try {
        const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
        const screenTrack = screenStream.getVideoTracks()[0];
        const oldTrack = localStreamRef.current?.getVideoTracks()[0];
        if (oldTrack) {
          localStreamRef.current.removeTrack(oldTrack);
          oldTrack.stop();
        }
        localStreamRef.current.addTrack(screenTrack);
        if (localVideoRef.current) localVideoRef.current.srcObject = localStreamRef.current;
        Object.values(peersRef.current).forEach((pc) => {
          const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
          if (sender) sender.replaceTrack(screenTrack);
        });
        screenTrack.onended = () => toggleScreenShare();
        setIsScreenSharing(true);
      } catch {}
    }
  };

  const handleLeave = async () => {
    if (!window.confirm('Leave this session?')) return;
    clearTimeout(pollingRef.current);
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    Object.values(peersRef.current).forEach((pc) => pc.close());
    try {
      await api.leaveSession(session.session_id);
    } catch {}
    onLeave?.();
  };

  // A join can arrive after the peer's video tile was built — fix up its label.
  useEffect(() => {
    participants.forEach((p) => {
      const label = document.querySelector(`#tile-${p.id} .vr-tile-name`);
      if (label && p.name) label.textContent = p.name;
      const av = document.querySelector(`#tile-${p.id} .vr-avatar`);
      if (av && p.name) av.textContent = p.name.trim()[0]?.toUpperCase() || '?';
    });
  }, [participants]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else stageRef.current?.requestFullscreen?.().catch(() => {});
  };

  const everyone = [{ id: user?.id, name: user?.name, role: user?.role, you: true }, ...participants];
  const showCamCover = (!localVideoOn || isVideoOff) && !isScreenSharing;
  const diagnostics = [
    `local cam: ${localVideoOn ? (isVideoOff ? 'off' : 'on') : 'none'}`,
    `turn relay: ${hasTurn === null ? '—' : (hasTurn ? 'configured' : 'NOT configured')}`,
    ...participants.map((p) => {
      const s = debug[p.id] || {};
      return `${p.name}: ice=${s.ice || '—'} conn=${s.conn || '—'} video=${s.videoTrack || '—'} audio=${s.audioTrack || '—'}`;
    }),
  ].join('\n');

  return (
    <div className="video-room vr">
      <div className="video-body vr-body">
        <section className="vr-stage vr-card" ref={stageRef}>
          <header className="vr-stage-head">
            <RoomTitle
              kicker="Live class"
              title={session.course_name || 'Live Session'}
              subtitle={`${formatRoomDate(session.start_time)}${session.tutor_name ? ` · ${session.tutor_name}` : ''}`}
            />
            <div className="vr-timer">
              <div className="vr-timer-label"><span className="vr-live-dot" /> In call</div>
              <div className="vr-timer-value"><CallTimer /></div>
            </div>
          </header>

          {error && <div className="vr-alert" role="status">{error}</div>}

          <div className="vr-stage-body">
            <div className="vr-grid" data-count={Math.min(everyone.length, 7)}>
              <div className="vr-tile">
                <video ref={localVideoRef} autoPlay playsInline muted className="local-video" />
                {showCamCover && (
                  <div className="vr-tile-cover"><Avatar name={user?.name} large /></div>
                )}
                {isMuted && <span className="vr-tile-muted" title="Your mic is off"><Icon name="micOff" size={14} /></span>}
                <span className="vr-tile-name">You · {user?.name}</span>
              </div>
              <div id="remote-videos" className="vr-remote" />
            </div>
          </div>

          <div className="vr-controls">
            <button type="button" className="vr-btn vr-controls-side" onClick={toggleFullscreen} title="Full screen" aria-label="Full screen">
              <Icon name="expand" />
            </button>
            <button type="button" className={`vr-btn${isMuted ? ' is-off' : ''}`} onClick={toggleMute} title={isMuted ? 'Unmute' : 'Mute'} aria-label={isMuted ? 'Unmute' : 'Mute'} aria-pressed={isMuted}>
              <Icon name={isMuted ? 'micOff' : 'mic'} />
            </button>
            <button type="button" className={`vr-btn${isVideoOff ? ' is-off' : ''}`} onClick={toggleVideo} title={isVideoOff ? 'Turn on camera' : 'Turn off camera'} aria-label={isVideoOff ? 'Turn on camera' : 'Turn off camera'} aria-pressed={isVideoOff}>
              <Icon name={isVideoOff ? 'videoOff' : 'video'} />
            </button>
            <button type="button" className={`vr-btn${isScreenSharing ? ' is-on' : ''}`} onClick={toggleScreenShare} title={isScreenSharing ? 'Stop sharing' : 'Share screen'} aria-label={isScreenSharing ? 'Stop sharing' : 'Share screen'} aria-pressed={isScreenSharing}>
              <Icon name="share" />
            </button>
            <button type="button" className="vr-leave" onClick={handleLeave} title="Leave session">
              <Icon name="phoneOff" size={18} /><span className="vr-leave-text">Leave class</span>
            </button>
          </div>
        </section>

        <aside className="vr-side">
          <div className="vr-card vr-side-card">
            <div className="vr-side-head">
              <h4 className="vr-side-title"><Icon name="users" size={18} /> In session</h4>
              <span className="vr-count">{everyone.length}</span>
            </div>
            <ul className="vr-people">
              {everyone.map((p, i) => (
                <li key={p.id ?? p.name} className="vr-person">
                  <Avatar name={p.name} index={i} />
                  <div className="vr-person-main">
                    <div className="vr-person-name">{p.name}{p.you && <span className="vr-you">You</span>}</div>
                    {p.role && <div className="vr-person-role">{p.role}</div>}
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <div className="vr-card vr-side-card">
            <div className="vr-side-head">
              <h4 className="vr-side-title">Connection</h4>
            </div>
            <div className="vr-meta">
              {videoProvider && (
                <div className="vr-meta-row" title="Active video provider (Settings → Video / Meeting Provider)">
                  Provider
                  <span className={`vr-pill ${videoProvider === 'zoom' ? 'vr-pill-zoom' : 'vr-pill-webrtc'}`}>{videoProvider === 'zoom' ? 'Zoom' : 'WebRTC'}</span>
                </div>
              )}
              {videoProvider === 'zoom' && zoomStatus && (
                <div className="vr-meta-row" title={zoomStatus.error || (zoomStatus.connected ? 'Zoom API reachable' : 'Zoom API not connected')}>
                  Zoom API
                  <strong>
                    <span className="vr-status-dot" style={{ background: zoomStatus.connected ? '#77DD77' : (zoomStatus.configured === false ? '#C9C6D9' : '#FF0D00') }} />
                    {zoomStatus.connected ? 'Connected' : (zoomStatus.configured === false ? 'Not configured' : 'Error')}
                  </strong>
                </div>
              )}
              <div className="vr-meta-row">
                Your camera
                <strong>{localVideoOn ? (isVideoOff ? 'Off' : 'On') : 'Unavailable'}</strong>
              </div>
              <details className="vr-diag">
                <summary>Connection details</summary>
                <pre>{diagnostics}</pre>
              </details>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
