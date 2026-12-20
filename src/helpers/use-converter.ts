import { ConversionState } from "@/types/conversion";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useRef } from "react";
import { useConversionStatesStore } from "@/services/store";
import { generateSafeFilePath } from "@/utils";
import { Command } from "@tauri-apps/plugin-shell";
import { useDeleteConversionState, useSaveConversionState, useUpdateConversionOutputPath, useUpdateConversionStatus } from "@/services/mutations";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ulid } from "ulid";
import { useThrottledCallback } from '@tanstack/react-pacer/throttler';
import * as fs from "@tauri-apps/plugin-fs";
import { requeueInterruptedConversions } from "@/services/database";

const MAX_PARALLEL_CONVERSIONS = 1; // ffmpeg encodes are CPU-bound, unlike I/O-bound downloads

function getFileName(filePath: string): string {
    const parts = filePath.split(/[\\/]/);
    return parts[parts.length - 1];
}

function getFileExt(filePath: string): string | null {
    const name = getFileName(filePath);
    const idx = name.lastIndexOf('.');
    return idx > 0 ? name.slice(idx + 1) : null;
}

function buildOutputPath(inputPath: string, targetExt: string): string {
    const lastDot = inputPath.lastIndexOf('.');
    const base = lastDot !== -1 ? inputPath.slice(0, lastDot) : inputPath;
    return `${base}.${targetExt}`;
}

interface ProbeResult {
    durationSeconds: number | null;
    hasVideo: boolean;
    sizeBytes: number | null;
}

async function probeFile(inputPath: string): Promise<ProbeResult> {
    const args = ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', inputPath];
    const command = Command.sidecar('binaries/ffprobe', args);
    const output = await command.execute();
    if (output.code !== 0) {
        throw new Error(`ffprobe failed: ${output.stderr}`);
    }
    const parsed = JSON.parse(output.stdout);
    const hasVideo = (parsed.streams || []).some((s: any) => s.codec_type === 'video');
    const durationSeconds = parsed.format?.duration ? parseFloat(parsed.format.duration) : null;
    const sizeBytes = parsed.format?.size ? parseInt(parsed.format.size, 10) : null;
    return { durationSeconds, hasVideo, sizeBytes };
}

type VideoEncoder = 'h264_nvenc' | 'h264_amf' | 'h264_qsv' | 'libx264';

// Hardware encoders in preference order: a discrete NVIDIA/AMD GPU before Intel's integrated
// Quick Sync, so a desktop with both picks the dGPU. h264_mf (Media Foundation) is left out on
// purpose: with no GPU driver it silently falls back to a software MFT with weak rate control.
const HARDWARE_ENCODERS: VideoEncoder[] = ['h264_nvenc', 'h264_amf', 'h264_qsv'];

// Each targets roughly the same visual quality as libx264 crf 20. Hardware encoders give up some
// compression efficiency for speed, so their files run somewhat larger at the same quality.
const VIDEO_ENCODER_ARGS: Record<VideoEncoder, string[]> = {
    h264_nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', '23', '-b:v', '0', '-pix_fmt', 'yuv420p'],
    h264_amf: ['-c:v', 'h264_amf', '-usage', 'transcoding', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '22', '-qp_b', '24', '-pix_fmt', 'yuv420p'],
    // Quick Sync only accepts nv12 for 8-bit input; it is the same 4:2:0 layout as yuv420p.
    h264_qsv: ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', '23', '-pix_fmt', 'nv12'],
    // veryfast rather than medium: on a 4-core CPU, medium encodes 1080p at only ~1.4-2x
    // realtime, so a 50-minute video takes over half an hour. veryfast is ~2x quicker and,
    // because CRF targets a quality level rather than a bitrate, benchmarked slightly
    // smaller at the same crf 20 — the tradeoff is compression efficiency, not visible quality.
    libx264: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'],
};

const ENCODER_PROBE_TIMEOUT_MS = 15_000;

// Being compiled into ffmpeg says nothing about the machine (the bundled build lists nvenc, amf
// and qsv everywhere), so each candidate is proven with a short real encode using the exact
// arguments a conversion would use. A missing GPU or driver fails in well under a second.
async function encoderWorks(encoder: VideoEncoder): Promise<boolean> {
    const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=1280x720:r=30', '-frames:v', '10', ...VIDEO_ENCODER_ARGS[encoder], '-f', 'null', '-'];
    const command = Command.sidecar('binaries/ffmpeg', args);
    return new Promise<boolean>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (ok: boolean) => {
            clearTimeout(timer);
            resolve(ok);
        };
        command.on('close', (data) => finish(data.code === 0));
        command.on('error', () => finish(false));
        command.spawn().then((child) => {
            // A wedged driver must not stall the conversion queue forever.
            timer = setTimeout(() => {
                child.kill().catch(() => {});
                finish(false);
            }, ENCODER_PROBE_TIMEOUT_MS);
        }, () => finish(false));
    });
}

let videoEncoderDetection: Promise<VideoEncoder> | null = null;

// Detected once per app run, on the first video conversion, and shared by every useConverter().
function detectVideoEncoder(): Promise<VideoEncoder> {
    videoEncoderDetection ??= (async () => {
        for (const encoder of HARDWARE_ENCODERS) {
            if (await encoderWorks(encoder)) {
                console.info(`Video conversion will use hardware encoder ${encoder}`);
                return encoder;
            }
        }
        console.info('No working hardware video encoder found; video conversion will use libx264');
        return 'libx264';
    })();
    return videoEncoderDetection;
}

async function removePartialOutput(outputPath: string | null): Promise<void> {
    if (!outputPath) return;
    try {
        if (await fs.exists(outputPath)) {
            await fs.remove(outputPath);
        }
    } catch (e) {
        console.error(`Failed to remove partial conversion output "${outputPath}": ${e}`);
    }
}

// Module-level rather than refs: they must be shared by every useConverter() instance and
// outlive re-renders. Entries are never removed — ULIDs are tiny and never reused.
// settled: ffmpeg has exited (or is being killed), so any trailing throttled progress save
// must be dropped — otherwise its upsert lands after the final status update and writes the
// row back as 'converting' (or re-inserts a cancelled row), wedging the queue.
const settledConversionIds = new Set<string>();
// canceled: the exit is user-initiated, so the close handler cleans up instead of reporting failure.
const canceledConversionIds = new Set<string>();

let interruptedRecovery: Promise<void> | null = null;

export function recoverInterruptedConversions(): Promise<void> {
    interruptedRecovery ??= (async () => {
        try {
            const interrupted = await requeueInterruptedConversions();
            for (const state of interrupted) {
                // output_path is recorded at spawn and was a fresh, non-existing path then,
                // so whatever is there now is this conversion's own partial output.
                await removePartialOutput(state.output_path);
            }
        } catch (e) {
            console.error(`Failed to recover interrupted conversions: ${e}`);
        }
    })();
    return interruptedRecovery;
}

export default function useConverter() {
    const globalConversionStates = useConversionStatesStore((state) => state.conversionStates);
    const setConversionState = useConversionStatesStore((state) => state.setConversionState);
    const removeConversionState = useConversionStatesStore((state) => state.removeConversionState);

    const queryClient = useQueryClient();
    const conversionStateSaver = useSaveConversionState();
    const conversionStatusUpdater = useUpdateConversionStatus();
    const conversionOutputPathUpdater = useUpdateConversionOutputPath();
    const conversionStateDeleter = useDeleteConversionState();

    const ongoingConversions = globalConversionStates.filter(state => state.conversion_status === 'converting' || state.conversion_status === 'starting');
    const queuedConversions = globalConversionStates.filter(state => state.conversion_status === 'queued').sort((a, b) => (a.queue_index ?? 0) - (b.queue_index ?? 0));

    const isProcessingQueueRef = useRef(false);

    const updateConversionProgress = useThrottledCallback((state: ConversionState) => {
        if (settledConversionIds.has(state.conversion_id)) return;
        conversionStateSaver.mutate(state, {
            onSuccess: () => {
                queryClient.invalidateQueries({ queryKey: ['conversion-states'] });
            },
            onError: (error) => {
                console.error("Failed to save conversion state:", error);
            }
        });
    }, { key: 'update-conversion-progress', wait: 500 });

    const failConversion = (state: ConversionState, errorMessage: string, notify: boolean) => {
        const erroredState: ConversionState = { ...state, conversion_status: 'errored', error_message: errorMessage };
        setConversionState(erroredState);
        conversionStatusUpdater.mutate({ conversion_id: state.conversion_id, conversion_status: 'errored', error_message: errorMessage }, {
            onSuccess: () => {
                queryClient.invalidateQueries({ queryKey: ['conversion-states'] });
                if (notify) {
                    toast.error("Conversion Failed", {
                        description: `Failed to convert "${state.input_filename}".`,
                    });
                }
            },
            onError: (error) => console.error("Failed to update conversion status:", error)
        });
    };

    // encoderOverride is only passed for the libx264 retry after a hardware encode fails.
    const runConversion = async (initialState: ConversionState, encoderOverride?: VideoEncoder): Promise<void> => {
        const rawOutputPath = buildOutputPath(initialState.input_path, initialState.output_format);
        const outputPath = await generateSafeFilePath(rawOutputPath);

        const isVideo = initialState.conversion_type === 'video_to_mp4';
        const encoder: VideoEncoder | null = isVideo ? (encoderOverride ?? await detectVideoEncoder()) : null;

        const args = encoder
            ? ['-y', '-i', initialState.input_path, ...VIDEO_ENCODER_ARGS[encoder], '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', outputPath]
            : ['-y', '-i', initialState.input_path, '-vn', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2', '-progress', 'pipe:1', '-nostats', outputPath];

        const command = Command.sidecar('binaries/ffmpeg', args);
        let buffer: Record<string, string> = {};
        // Mutable — the progress handler below must see process_id after spawn(),
        // not the initialState snapshot from before the process existed.
        let currentState: ConversionState = { ...initialState };
        // Last few stderr lines, so a failed encode leaves a reason in the console.
        const stderrTail: string[] = [];
        command.stderr.on('data', (line: string) => {
            stderrTail.push(line.trimEnd());
            if (stderrTail.length > 10) stderrTail.shift();
        });

        command.stdout.on('data', (line: string) => {
            const trimmed = line.trim();
            if (trimmed === '') return;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) return;
            const key = trimmed.slice(0, eqIdx).trim();
            const value = trimmed.slice(eqIdx + 1).trim();
            buffer[key] = value;

            if (key === 'progress') {
                const outTimeUs = buffer['out_time_us'] ? parseInt(buffer['out_time_us'], 10) : null;
                const speedStr = buffer['speed'] || '';
                const speed = speedStr.endsWith('x') ? parseFloat(speedStr.slice(0, -1)) : null;
                let percent: number | null = null;
                if (outTimeUs !== null && currentState.input_duration) {
                    percent = Math.min(100, (outTimeUs / 1_000_000 / currentState.input_duration) * 100);
                }
                currentState = {
                    ...currentState,
                    conversion_status: 'converting',
                    progress: percent,
                    speed: speed
                };
                updateConversionProgress(currentState);
                buffer = {};
            }
        });

        command.on('close', async (data: any) => {
            if (canceledConversionIds.has(currentState.conversion_id)) {
                settledConversionIds.add(currentState.conversion_id);
                // cancelConversion owns the store/DB cleanup; the file is only
                // deletable now that ffmpeg has released it.
                await removePartialOutput(outputPath);
                processQueuedConversions();
                return;
            }
            if (data.code !== 0 && encoder && encoder !== 'libx264') {
                // A working GPU encoder can still reject a particular input: beyond its size
                // limits (h264 hardware tops out around 4096 px wide, so 8K fails), an unusual
                // pixel format, or a driver hiccup. Redo it on the CPU rather than fail it.
                // Not marked settled: the conversion goes on, and a late progress save from
                // this attempt only rewrites 'converting', which the retry sets again anyway.
                console.warn(`${encoder} failed on "${currentState.input_filename}" (code ${data.code}); retrying with libx264.\n${stderrTail.join('\n')}`);
                await removePartialOutput(outputPath);
                // 'starting' (with no pid) disables Cancel until the retry's ffmpeg exists, as for
                // a fresh start, and still counts as ongoing so the queue doesn't start another.
                const retryState: ConversionState = { ...currentState, conversion_status: 'starting', process_id: null, progress: null, speed: null };
                setConversionState(retryState);
                try {
                    await runConversion(retryState, 'libx264');
                } catch (e) {
                    console.error(`Failed to start libx264 retry: ${e}`);
                    settledConversionIds.add(currentState.conversion_id);
                    failConversion(retryState, String(e), true);
                    processQueuedConversions();
                }
                return;
            }
            settledConversionIds.add(currentState.conversion_id);
            if (data.code === 0) {
                let filesize: number | null = null;
                try {
                    const outputExists = await fs.exists(outputPath);
                    if (outputExists) {
                        const info = await fs.stat(outputPath);
                        filesize = info.size;
                    }
                } catch (e) {
                    console.error(`Failed to stat converted output file: ${e}`);
                }
                const completedState: ConversionState = { ...currentState, conversion_status: 'completed', output_path: outputPath, filesize };
                setConversionState(completedState);
                conversionOutputPathUpdater.mutate({ conversion_id: currentState.conversion_id, output_path: outputPath, filesize }, {
                    onSuccess: () => {
                        conversionStatusUpdater.mutate({ conversion_id: currentState.conversion_id, conversion_status: 'completed' }, {
                            onSuccess: () => {
                                queryClient.invalidateQueries({ queryKey: ['conversion-states'] });
                                toast.success("Conversion Completed", {
                                    description: `"${currentState.input_filename}" was converted to .${currentState.output_format} successfully.`,
                                });
                            },
                            onError: (error) => console.error("Failed to update conversion status:", error)
                        });
                    },
                    onError: (error) => console.error("Failed to update conversion output path:", error)
                });
                processQueuedConversions();
            } else {
                console.error(`ffmpeg (${encoder ?? 'audio'}) exited with code ${data.code} on "${currentState.input_filename}":\n${stderrTail.join('\n')}`);
                failConversion(currentState, `ffmpeg exited with code ${data.code}`, true);
                processQueuedConversions();
            }
        });

        command.on('error', (error: any) => {
            settledConversionIds.add(currentState.conversion_id);
            if (canceledConversionIds.has(currentState.conversion_id)) return;
            console.error(`Error converting file: ${error}`);
            failConversion(currentState, String(error), false);
            processQueuedConversions();
        });

        const child = await command.spawn();
        // output_path is recorded now (not just on completion) so an interrupted conversion's
        // partial file can be found and removed by recoverInterruptedConversions next launch.
        currentState = { ...currentState, conversion_status: 'converting', process_id: child.pid, output_path: outputPath };
        conversionStateSaver.mutate(currentState, {
            onSuccess: () => {
                queryClient.invalidateQueries({ queryKey: ['conversion-states'] });
            },
            onError: (error) => console.error("Failed to save conversion state:", error)
        });
    };

    const startConversion = async (inputPath: string): Promise<void> => {
        try {
            const probe = await probeFile(inputPath);
            const conversionType = probe.hasVideo ? 'video_to_mp4' : 'audio_to_wav';
            const outputFormat = probe.hasVideo ? 'mp4' : 'wav';

            // Always enqueue — processQueuedConversions (guarded by isProcessingQueueRef and
            // driven by fresh store reads) is the sole place that decides when to actually
            // start ffmpeg, so concurrency stays correctly capped even under rapid-fire calls
            // (e.g. batch picking many files at once).
            // queue_index is read fresh from the store (not the render-time closure) so a tight
            // loop of startConversion calls (batch picking) assigns distinct, increasing indices.
            const freshQueuedCount = useConversionStatesStore.getState().conversionStates.filter(s => s.conversion_status === 'queued').length;
            const state: ConversionState = {
                conversion_id: ulid(),
                conversion_status: 'queued',
                conversion_type: conversionType,
                queue_index: freshQueuedCount,
                input_path: inputPath,
                input_filename: getFileName(inputPath),
                input_ext: getFileExt(inputPath),
                input_filesize: probe.sizeBytes,
                input_duration: probe.durationSeconds,
                output_path: null,
                output_format: outputFormat,
                process_id: null,
                progress: null,
                speed: null,
                filesize: null,
                error_message: null
            };

            await conversionStateSaver.mutateAsync(state);
            setConversionState(state);
            queryClient.invalidateQueries({ queryKey: ['conversion-states'] });
        } catch (e) {
            console.error(`Failed to start conversion: ${e}`);
            toast.error("Conversion Failed", {
                description: `Failed to start converting "${getFileName(inputPath)}": ${e}`,
            });
            throw e;
        }
    };

    const cancelConversion = async (state: ConversionState): Promise<void> => {
        try {
            if ((state.conversion_status === 'converting' || state.conversion_status === 'starting') && state.process_id) {
                // Before the kill, so the close handler it triggers already sees the cancellation.
                canceledConversionIds.add(state.conversion_id);
                settledConversionIds.add(state.conversion_id);
                await invoke('kill_all_process', { pid: state.process_id });
            }
            removeConversionState(state.conversion_id);
            await conversionStateDeleter.mutateAsync(state.conversion_id);
            queryClient.invalidateQueries({ queryKey: ['conversion-states'] });
            isProcessingQueueRef.current = false;
            processQueuedConversions();
        } catch (e) {
            console.error(`Failed to cancel conversion: ${e}`);
            isProcessingQueueRef.current = false;
            throw e;
        }
    };

    // Deliberately reads live state via getState() instead of the closure-captured
    // queuedConversions/ongoingConversions above. Those are only used as useCallback deps,
    // to make this function's identity change (and re-trigger the App.tsx effect) whenever
    // conversions change — the actual admission decision must use fresh state, because
    // React re-renders (which update the closure) are not guaranteed to have landed yet
    // between successive calls, especially when driven by rapid batch-enqueue loops.
    // Without this, two calls could both see the same item as 'queued' and both promote
    // it, spawning ffmpeg twice for one conversion_id.
    const processQueuedConversions = useCallback(async () => {
        if (isProcessingQueueRef.current) return;

        const freshStates = useConversionStatesStore.getState().conversionStates;
        const freshOngoing = freshStates.filter(s => s.conversion_status === 'converting' || s.conversion_status === 'starting');
        const freshQueued = freshStates.filter(s => s.conversion_status === 'queued').sort((a, b) => (a.queue_index ?? 0) - (b.queue_index ?? 0));

        if (!freshQueued.length || freshOngoing.length >= MAX_PARALLEL_CONVERSIONS) return;

        const currentState = freshQueued[0];
        const startingState: ConversionState = { ...currentState, conversion_status: 'starting', queue_index: null };
        try {
            isProcessingQueueRef.current = true;

            // Synchronous store update, before any await — this is what actually closes the
            // race: any processQueuedConversions call that runs after this line (even one
            // already in flight when this one started) will see this item as no longer queued.
            setConversionState(startingState);
            await conversionStateSaver.mutateAsync(startingState);
            queryClient.invalidateQueries({ queryKey: ['conversion-states'] });

            await runConversion(startingState);
        } catch (e) {
            console.error("Error processing conversion queue:", e);
            // Failed before ffmpeg was running (e.g. spawn failed). Left as 'starting' it would
            // count as ongoing forever and block the queue — and Cancel is disabled while starting.
            failConversion(startingState, String(e), false);
        } finally {
            isProcessingQueueRef.current = false;
        }
    }, [queuedConversions, ongoingConversions, queryClient]);

    return { startConversion, cancelConversion, processQueuedConversions };
}
