"""Video-only LAN RTSP for 酷豆丁, using the shared single-camera worker."""

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from haimababi import main as single_camera
    from tplink_camera import open_video, video_track
finally:
    sys.path.pop(0)


def original(av, url, output):
    """Copy the original video to a non-seekable fragmented MP4 pipe."""
    with open_video(av, url) as source:
        track = video_track(source)
        with av.open(output, "w", format="mp4", options={
            "movflags": "empty_moov+default_base_moof+frag_keyframe+skip_trailer",
            "frag_duration": "500000",
        }) as mp4:
            video = mp4.add_stream_from_template(track, opaque=True)
            video.metadata.clear()
            video.codec_context.codec_tag = "hvc1" if track.codec_context.name == "hevc" else "avc1"
            previous = position = None
            for packet in source.demux(track):
                # RTSP can join part way through a group of pictures. An inter
                # frame without its references cannot start a new playback.
                if not packet.size or packet.is_corrupt or (position is None and not packet.is_keyframe):
                    continue
                # RTP may omit DTS or the first timestamp. Start at zero and
                # retain the original frame spacing and B-frame offsets.
                stamp = packet.dts if packet.dts is not None else packet.pts
                if position is None:
                    position = 0
                elif previous is not None and stamp is not None and stamp > previous:
                    position += stamp - previous
                else:
                    step = packet.duration or round(1 / ((track.average_rate or 15) * packet.time_base))
                    position += max(1, step)
                previous = stamp
                offset = max(0, packet.pts - stamp) if packet.pts is not None else 0
                packet.dts = position
                packet.pts = position + offset
                packet.stream = video
                mp4.mux(packet)
                output.flush()


def main(source, output):
    return single_camera(source, output, original=original)


if __name__ == "__main__":
    sys.exit(main(sys.stdin.buffer, sys.stdout.buffer))
