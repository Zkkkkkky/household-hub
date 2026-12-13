// The installer's release digest pins each upstream block changed below.
export function adaptWatch(source) {
    return source
        .replace('from aiortc import (', 'from aiortc import (\n    RTCBundlePolicy,')
        .replace('from .remote_ice import RemoteIce', [
            'from .remote_ice import RemoteIce',
            'from .signaling import handle_control, ready_for_offer, wait_for_frame',
            'from .watch import Watch, is_x1_omni, ping_result, x1_offer',
        ].join('\n'))
        .replace('    session_token: str\n', '    session_token: str\n    watch: Watch | None = None\n')
        .replace('        session_token=str(creds["SessionToken"]),', [
            '        session_token=str(creds["SessionToken"]),',
            '        watch=Watch(session, rest_config.portal_url, data["session"], params, headers, _signature),',
        ].join('\n'))
        .replace("    \"\"\"Send the app's stream-start appping command.\"\"\"", '    """Check for a device acknowledgement, when present."""')
        .replace(') -> None:\n    """Check for a device acknowledgement', ') -> str:\n    """Check for a device acknowledgement')
        .replace('        return\n\n    service_id =', '        return "unknown"\n\n    service_id =')
        .replace(/        await response\.read\(\)\n        if response\.status >= 400:[\s\S]*?^            \)$/m,
            '        return ping_result(response.status, await response.read())')
        // Advertise only codecs this client can actually decode on X1. Keep
        // the first-choice constrained baseline profile and offer baseline too.
        .replace('def _prefer_h264(transceiver: Any) -> None:', 'def _prefer_h264(transceiver: Any, native: bool = False) -> None:')
        .replace('    if h264:\n        transceiver.setCodecPreferences(h264)', [
            '    if native:',
            '        h264.sort(key=lambda codec: codec.parameters.get("profile-level-id") != "42e01f")',
            '        h264.extend(codec for codec in capabilities.codecs if codec.mimeType.lower() == "video/vp8")',
            '    if h264:',
            '        transceiver.setCodecPreferences(h264)',
        ].join('\n'))
        .replace('        self.pc = RTCPeerConnection(\n            configuration=RTCConfiguration(iceServers=ice_servers)\n        )', [
            '        native = is_x1_omni(self.robot)',
            '        config = RTCConfiguration(iceServers=ice_servers)',
            '        if native:',
            '            config.bundlePolicy = RTCBundlePolicy.MAX_BUNDLE',
            '        self.pc = RTCPeerConnection(configuration=config)',
        ].join('\n'))
        .replace('        _prefer_h264(video)\n        self._install_opus_rewriter()', [
            '        _prefer_h264(video, native)',
            '        if not native:',
            '            self._install_opus_rewriter()',
        ].join('\n'))
        .replace('sdp=_rewrite_offer(offer.sdp),', 'sdp=x1_offer(offer.sdp) if native else _rewrite_offer(offer.sdp),')
        // X1 can still be waking when the local network finishes gathering ICE.
        // Wait within this single watch, without reopening or replaying the offer.
        .replace('        self.status = "connecting"\n        http =', [
            '        self.status = "connecting"',
            '        earliest_offer = asyncio.get_running_loop().time() + 4',
            '        http =',
        ].join('\n'))
        .replace('        offer_payload = json.dumps(', [
            '        if native and not await ready_for_offer(self, earliest_offer):',
            '            return False',
            '        offer_payload = json.dumps(',
        ].join('\n'))
        .replace('            close_timeout=10,', '            close_timeout=2,')
        .replace('        kind = str(\n            message.get("messageType")', [
            '        if not isinstance(message, dict) or await handle_control(self, message):',
            '            return',
            '        kind = str(',
            '            message.get("messageType")',
        ].join('\n'))
        .replace('                    await self._handle(incoming)', [
            '                    await self._handle(incoming)',
            '                    if self.stop_event.is_set():',
            '                        return',
            '                if not self.stop_event.is_set():',
            '                    self.error = "kvs_closed"',
            '                    self.status = "error"',
            '                    self.stop_event.set()',
        ].join('\n'))
        .replace('                    self.error = str(exc)', '                    self.error = "kvs_closed"')
        .replace('_LOGGER.exception(\n                        "ECOVACS WebRTC signaling receive loop failed"', '_LOGGER.warning(\n                        "ECOVACS WebRTC signaling receive loop failed"')
        .replace('            await asyncio.wait_for(\n                self.first_frame_event.wait(),\n                timeout=timeout,\n            )\n            return True',
            '            return await wait_for_frame(self, timeout, answer_timeout=12 if native else None)')
        .replace('                "video_frames=%d audio_frames=%d error=%r",', '                "video_frames=%d audio_frames=%d ping=%s error=%r",')
        .replace('                self.audio_frames,\n                self.error,', '                self.audio_frames,\n                self.ping_result,\n                self.error,')
        .replace('        self.remote_ice = RemoteIce()', '        self.remote_ice = RemoteIce()\n        self.ping_result = "unknown"')
        .replace('remote={self.remote_ice.added}")', 'remote={self.remote_ice.added}")\n                if self.ping_result == "rejected":\n                    self.error = "ping_rejected"')
        // Register the watch before the next network operation. All teardown
        // paths converge on stop(), including a failure during the initial ping.
        .replace(/            await async_send_app_ping\([\s\S]*?^            \)\n\n/m, '')
        .replace('            self.sessions[did] = live', [
            '            self.sessions[did] = live',
            '            live.ping_result = await async_send_app_ping(',
            '                self.http, credentials=self.credentials, robot=robot,',
            '            )',
        ].join('\n'))
        .replace('        if self.status != "error":\n            self.status = "stopped"', [
            '        self.latest_jpeg = None',
            '        if self.session_info.watch is not None:',
            '            await self.session_info.watch.close()',
            '        if self.status != "error":',
            '            self.status = "stopped"',
        ].join('\n'))
        .replace('        if task is not None and not task.done():', '        if task is not None and task is not asyncio.current_task() and not task.done():')
        .replace('        self.last_images: dict[str, bytes] = {}\n', '')
        .replace('        return self.last_images.get(did)', '        return None')
        .replace(/^ +if (live|existing|failed)\.latest_jpeg is not None:\n +self\.last_images\[did\] = \1\.latest_jpeg\n/gm, '')
        .replace('        except Exception as exc:\n            _LOGGER.exception("ECOVACS Live View start failed")',
            '        except (Exception, asyncio.CancelledError) as exc:\n            _LOGGER.warning("ECOVACS Live View start failed (%s)", type(exc).__name__)')
        .replace('            self.errors[did] = str(exc)\n            self._notify()', [
            '            self.errors[did] = "session_failed"',
            '            self._notify()',
            '            if isinstance(exc, asyncio.CancelledError):',
            '                raise',
        ].join('\n'))
}
