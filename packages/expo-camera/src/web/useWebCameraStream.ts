/* eslint-env browser */
import * as React from 'react';

import type {
  CameraReadyListener,
  CameraType,
  MountErrorListener,
  WebCameraSettings,
} from '../Camera.types';
import * as Utils from './WebCameraUtils';
import { FacingModeToCameraType } from './WebConstants';

const VALID_SETTINGS_KEYS = [
  'autoFocus',
  'flashMode',
  'exposureCompensation',
  'colorTemperature',
  'iso',
  'brightness',
  'contrast',
  'saturation',
  'sharpness',
  'focusDistance',
  'whiteBalance',
  'zoom',
] as const;

function useLoadedVideo(video: HTMLVideoElement | null, onLoaded: () => void) {
  React.useEffect(() => {
    if (video) {
      video.addEventListener('loadedmetadata', () => {
        // without this async block the constraints aren't properly applied to the camera,
        // this means that if you were to turn on the torch and swap to the front camera,
        // then swap back to the rear camera the torch setting wouldn't be applied.
        requestAnimationFrame(() => {
          onLoaded();
        });
      });
    }
  }, [video]);
}

export function useWebCameraStream(
  video: React.MutableRefObject<HTMLVideoElement | null>,
  preferredType: CameraType,
  settings: Record<string, any>,
  {
    onCameraReady,
    onMountError,
  }: { onCameraReady?: CameraReadyListener; onMountError?: MountErrorListener }
): {
  type: CameraType | null;
  mediaTrackSettings: MediaTrackSettings | null;
} {
  const isStartingCamera = React.useRef<boolean | null>(false);
  // The camera type the running start is for and the one asked for last: a camera type asked for during
  // a start is applied after it, instead of being dropped.
  const startingType = React.useRef<CameraType | null>(null);
  const latestType = React.useRef(preferredType);
  latestType.current = preferredType;
  const [restartCount, setRestartCount] = React.useState(0);
  // A camera that finishes starting after the clean-up on dismount has to be closed where it arrives,
  // or it keeps running (and keeps the device busy) until the page is closed.
  const isMounted = React.useRef(true);
  const activeStreams = React.useRef<MediaStream[]>([]);
  const capabilities = React.useRef<WebCameraSettings>({
    autoFocus: 'continuous',
    flashMode: 'off',
    whiteBalance: 'continuous',
    zoom: 0,
  });
  const [stream, setStream] = React.useState<MediaStream | null>(null);

  const mediaTrackSettings = React.useMemo(() => {
    return stream?.getTracks()[0]?.getSettings() ?? null;
  }, [stream]);

  // The actual camera type - this can be different from the incoming camera type.
  const type = React.useMemo(() => {
    if (!mediaTrackSettings) {
      return null;
    }
    if (mediaTrackSettings.facingMode) {
      return FacingModeToCameraType[mediaTrackSettings.facingMode] ?? null;
    }
    // On desktop no value will be returned, in this case we should assume the cameraType is 'front',
    // unless the camera's label says otherwise (e.g. "Microsoft Camera Rear" on Windows).
    const label = stream?.getTracks()[0]?.label ?? '';
    return Utils.labelMatchesCameraType(label, 'back') ? 'back' : 'front';
  }, [stream, mediaTrackSettings]);

  const closeActiveStreams = React.useCallback(() => {
    activeStreams.current.forEach(Utils.stopMediaStream);
    activeStreams.current = [];
  }, []);

  // Request a stream, or resolve to `null` and report the error. Some devices can't run two cameras at once:
  // opening one while another streams fails. Then close the open streams and try once more.
  const requestStreamAsync = React.useCallback(
    async (request: () => Promise<MediaStream>): Promise<MediaStream | null> => {
      try {
        return await request().catch((error) => {
          if (!Utils.isCameraBusyError(error) || activeStreams.current.length === 0) {
            throw error;
          }
          closeActiveStreams();
          return request();
        });
      } catch (nativeEvent: any) {
        if (__DEV__) {
          console.warn(`Error requesting UserMedia for type "${preferredType}":`, nativeEvent);
        }
        onMountError?.({ nativeEvent });
        return null;
      }
    },
    [preferredType, onMountError, closeActiveStreams]
  );

  // The browser selects a camera by `facingMode`, which camera drivers often don't report (e.g. on Windows).
  // Then it returns its default camera: the active one when toggling, or the front camera of a tablet when
  // the rear one was asked for. Switch to the camera whose label matches the preferred type, or when toggling,
  // to the next camera.
  const selectCameraAsync = React.useCallback(
    async (nextStream: MediaStream): Promise<MediaStream | null> => {
      const isActiveCamera = Utils.compareStreams(nextStream, stream);
      if (!isActiveCamera && Utils.getStreamCameraType(nextStream) === preferredType) {
        return nextStream;
      }
      const nextDeviceId = (nextStream.getVideoTracks?.() ?? nextStream.getTracks?.() ?? [])[0]?.getSettings().deviceId;
      const deviceId = nextDeviceId
        ? await Utils.findOtherCameraDeviceId(preferredType, nextDeviceId, isActiveCamera).catch(
            () => null
          )
        : null;
      if (!nextDeviceId || !deviceId) {
        return nextStream;
      }
      // Close every stream before opening the other camera: some devices can't run two cameras at once.
      Utils.stopMediaStream(nextStream);
      closeActiveStreams();
      const otherStream = await requestStreamAsync(() => Utils.getStreamDeviceById(deviceId));
      // The other camera can't be started: back to the one the browser chose.
      return otherStream ?? (await requestStreamAsync(() => Utils.getStreamDeviceById(nextDeviceId)));
    },
    [preferredType, stream, requestStreamAsync, closeActiveStreams]
  );

  // The active camera doesn't report its side (e.g. on Windows), so the browser can't select the other one
  // by `facingMode`: asked for it, it returns its default camera. Switch by the list of cameras instead: to
  // the camera whose label matches the preferred type, else to the next one, so that every camera can be
  // reached by toggling. The active camera is closed first: a device that can't run two cameras at once
  // rejects the request for a second one, or never answers it.
  // Resolves to `undefined` if there is no other camera.
  const switchCameraAsync = React.useCallback(
    async (activeDeviceId: string): Promise<MediaStream | null | undefined> => {
      const deviceId = await Utils.findOtherCameraDeviceId(
        preferredType,
        activeDeviceId,
        true
      ).catch(() => null);
      if (!deviceId || !isMounted.current) {
        return undefined;
      }
      closeActiveStreams();
      const otherStream = await requestStreamAsync(() => Utils.getStreamDeviceById(deviceId));
      // The other camera can't be started: back to the active one.
      return (
        otherStream ?? (await requestStreamAsync(() => Utils.getStreamDeviceById(activeDeviceId)))
      );
    },
    [preferredType, requestStreamAsync, closeActiveStreams]
  );

  const resumeAsync = React.useCallback(async (): Promise<boolean> => {
    const activeSettings = stream?.active
      ? (stream.getVideoTracks?.() ?? stream.getTracks?.() ?? [])[0]?.getSettings()
      : undefined;
    let nextStream: MediaStream | null;
    if (activeSettings?.deviceId && !activeSettings.facingMode) {
      const otherStream = await switchCameraAsync(activeSettings.deviceId);
      if (otherStream === undefined) {
        // The active camera is the only one: do nothing.
        return false;
      }
      nextStream = otherStream;
    } else {
      const preferredStream = await requestStreamAsync(() =>
        Utils.getPreferredStreamDevice(preferredType)
      );
      nextStream =
        preferredStream && isMounted.current
          ? await selectCameraAsync(preferredStream)
          : preferredStream;
    }
    if (!isMounted.current) {
      // Dismounted while the camera was starting.
      Utils.stopMediaStream(nextStream);
      return false;
    }
    if (stream?.active && Utils.compareStreams(nextStream, stream)) {
      // The active camera is the only one: close the duplicate stream and do nothing.
      // Without this check there is a screen flash while the video switches.
      Utils.stopMediaStream(nextStream);
      return false;
    }

    // Save a history of all active streams (usually 2+) so we can close them later.
    // Keeping them open makes swapping camera types much faster.
    if (nextStream && !activeStreams.current.some((value) => value.id === nextStream.id)) {
      activeStreams.current.push(nextStream);
    }

    setStream(nextStream);
    return false;
  }, [
    requestStreamAsync,
    selectCameraAsync,
    switchCameraAsync,
    preferredType,
    setStream,
    stream,
    activeStreams.current,
  ]);

  React.useEffect(() => {
    // Restart the camera and guard concurrent actions.
    if (isStartingCamera.current) {
      return;
    }
    isStartingCamera.current = true;
    startingType.current = preferredType;
    const onStarted = (isStarting: boolean) => {
      isStartingCamera.current = isStarting;
      if (isMounted.current && latestType.current !== startingType.current) {
        // Another camera type was asked for during the start: start again for it.
        setRestartCount((count) => count + 1);
      }
    };

    resumeAsync()
      .then(onStarted)
      // ensure the camera can be started again.
      .catch(() => onStarted(false));
  }, [preferredType, restartCount]);

  // Update the native camera with any custom capabilities.
  React.useEffect(() => {
    const changes: WebCameraSettings = {};

    for (const key of VALID_SETTINGS_KEYS) {
      if (key in settings) {
        const nextValue = settings[key];
        if (nextValue !== capabilities.current[key]) {
          changes[key] = nextValue;
        }
      }
    }

    const hasChanges = Object.keys(changes).length > 0;
    if (hasChanges) {
      Utils.syncTrackCapabilities(preferredType, stream, changes);
    }

    capabilities.current = { ...capabilities.current, ...changes };
  }, [
    settings.autoFocus,
    settings.flashMode,
    settings.exposureCompensation,
    settings.colorTemperature,
    settings.iso,
    settings.brightness,
    settings.contrast,
    settings.saturation,
    settings.sharpness,
    settings.focusDistance,
    settings.whiteBalance,
    settings.zoom,
  ]);

  const onCameraReadyRef = React.useRef(onCameraReady);
  onCameraReadyRef.current = onCameraReady;

  React.useEffect(() => {
    // set or unset the video source.
    const element = video.current;
    if (!element) {
      return;
    }
    Utils.setVideoSource(element, stream);
    if (!stream) {
      return;
    }

    // Only report the camera as ready once the video has a frame to capture,
    // otherwise `takePictureAsync` would throw `ERR_CAMERA_NOT_READY`.
    const readyEvents = ['loadeddata', 'canplay', 'canplaythrough', 'playing'] as const;
    const onVideoReady = () => {
      if (!Utils.isVideoReadyForCapture(element)) {
        return;
      }
      removeListeners();
      onCameraReadyRef.current?.();
    };
    const removeListeners = () => {
      for (const event of readyEvents) {
        element.removeEventListener(event, onVideoReady);
      }
    };
    for (const event of readyEvents) {
      element.addEventListener(event, onVideoReady);
    }
    onVideoReady();
    return removeListeners;
  }, [video.current, stream]);

  React.useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
      // Clean up on dismount, this is important for making sure the camera light goes off when the component is removed.
      for (const stream of activeStreams.current) {
        // Close all open streams.
        Utils.stopMediaStream(stream);
      }
      if (video.current) {
        // Invalidate the video source.
        Utils.setVideoSource(video.current, stream);
      }
    };
  }, []);

  // Update props when the video loads.
  useLoadedVideo(video.current, () => {
    Utils.syncTrackCapabilities(preferredType, stream, capabilities.current);
  });

  return {
    type,
    mediaTrackSettings,
  };
}
