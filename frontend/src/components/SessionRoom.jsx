import React, { useState, useEffect } from 'react';
import { api } from '../api';
import VideoRoom from './VideoRoom';
import LiveKitRoom from './LiveKitRoom';
import SessionEndToast from './SessionEndToast';

// Picks the video backend based on the admin's provider setting:
//   - 'livekit' → SFU webinar room (scales to 50-100+)
//   - 'zoom'    → hand over to the Zoom meeting made for this session (/join/<code>)
//   - anything else → built-in WebRTC mesh (good for small 1:1 / small groups)
// All call entry points render this so the choice is made in exactly one place.
export default function SessionRoom({ session, onLeave }) {
  const [provider, setProvider] = useState(null);
  const [zoomError, setZoomError] = useState('');

  useEffect(() => {
    let mounted = true;
    api.getAppSettings()
      .then(async (s) => {
        if (!mounted) return;
        if (s.video_provider === 'zoom') {
          // Zoom: the class runs in a Zoom meeting made for this session, on
          // the site's /join/<code> page (Meeting SDK). Joining was already
          // recorded by join-session, so just hand over to that page.
          setProvider('zoom');
          try {
            const { url } = await api.getZoomClass(session.session_id);
            if (mounted) window.location.assign(`${url}?auto=1`);
          } catch (err) {
            if (mounted) setZoomError(err.message || 'Could not open the Zoom class.');
          }
          return;
        }
        setProvider(s.video_provider === 'livekit' && s.livekit_configured ? 'livekit' : 'webrtc');
      })
      .catch(() => { if (mounted) setProvider('webrtc'); });
    return () => { mounted = false; };
  }, [session.session_id]);

  if (provider === 'zoom' && zoomError) {
    return (
      <div className="video-room" style={{ alignItems: 'center', justifyContent: 'center', gap: 12, textAlign: 'center', padding: 24 }}>
        <p style={{ color: '#cbd5e1', maxWidth: 420 }}>Couldn't open this class on Zoom: {zoomError}</p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-primary" onClick={() => { setZoomError(''); setProvider('webrtc'); }}>Join with built-in video instead</button>
          <button type="button" className="btn" onClick={() => onLeave?.()}>Back</button>
        </div>
      </div>
    );
  }

  if (!provider || provider === 'zoom') {
    return (
      <div className="video-room" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div className="spinner" />
        <p style={{ color: '#cbd5e1' }}>{provider === 'zoom' ? 'Opening the class on Zoom…' : 'Loading session…'}</p>
      </div>
    );
  }

  // The end-of-session countdown toast rides alongside whichever room renders,
  // so tutor and student both get warned regardless of the video backend.
  return (
    <>
      <SessionEndToast session={session} />
      {provider === 'livekit'
        ? <LiveKitRoom session={session} onLeave={onLeave} />
        : <VideoRoom session={session} onLeave={onLeave} />}
    </>
  );
}
