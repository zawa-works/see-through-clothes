'use strict';

const faceSignalTimeout = 1100;

function measureExpression(result, aspect) {
  const points = result.faceLandmarks[0];
  if (!points?.[386]) return null;
  const categories = result.faceBlendshapes?.[0]?.categories;
  const blend = (name) => categories?.find((category) => category.categoryName === name)?.score ?? 0;
  const distance = (first, second) => {
    const a = points[first];
    const b = points[second];
    return Math.hypot(a.x - b.x, (a.y - b.y) * aspect, a.z - b.z);
  };
  const scale = Math.max(distance(33, 263), .001);
  const leftEye = distance(386, 374) / Math.max(distance(263, 362), .001);
  const rightEye = distance(159, 145) / Math.max(distance(33, 133), .001);
  return {
    brow: (blend('browDownLeft') + blend('browDownRight')) / 2,
    squint: (blend('eyeSquintLeft') + blend('eyeSquintRight')) / 2,
    blink: Math.max(blend('eyeBlinkLeft'), blend('eyeBlinkRight')),
    smile: (blend('mouthSmileLeft') + blend('mouthSmileRight')) / 2,
    browGap: distance(55, 285) / scale,
    browHeight: (distance(55, 133) + distance(285, 362)) / (2 * scale),
    eyeOpen: (leftEye + rightEye) / 2
  };
}

function createExpressionTracker() {
  let neutral;
  let calibration;
  let phase = 'looking';
  let lastFace = -Infinity;
  let score = 0;
  let changeSince;

  function loseFace() {
    phase = 'looking';
    lastFace = -Infinity;
    calibration = undefined;
    score = 0;
    changeSince = undefined;
    return phase;
  }

  function reset() {
    neutral = undefined;
    return loseFace();
  }

  function observe(sample, now, sensitivity) {
    if (!sample) return now - lastFace > 220 ? loseFace() : phase;
    if (now - lastFace > faceSignalTimeout) loseFace();
    lastFace = now;

    if (!neutral) {
      calibration ??= { start: now, samples: [] };
      calibration.samples.push(sample);
      phase = 'calibrating';
      if (now - calibration.start >= 900 && calibration.samples.length >= 5) {
        // Use the median so blinking during calibration has little effect.
        neutral = Object.fromEntries(Object.keys(sample).map((key) => {
          const values = calibration.samples.map((reading) => reading[key]).sort((a, b) => a - b);
          return [key, values[Math.floor(values.length / 2)]];
        }));
        calibration = undefined;
        phase = 'relaxed';
      }
      return phase;
    }

    if (phase === 'looking') phase = 'relaxed';
    const smiling = sample.smile > .40 && sample.smile - neutral.smile > .20;
    const browEffort = Math.max(
      0,
      smiling ? 0 : (sample.brow - neutral.brow) / .080,
      (neutral.browGap - sample.browGap) / .037,
      (neutral.browHeight - sample.browHeight) / .04
    );
    const eyeRatio = sample.eyeOpen / Math.max(neutral.eyeOpen, .01);
    const eyesClosed = sample.blink > .65 || eyeRatio < .38;
    const eyeEffort = eyesClosed || smiling ? 0 : Math.max(
      0, (sample.squint - neutral.squint) / .16, (1 - eyeRatio) / .27
    );
    const effort = Math.max(browEffort, eyeEffort, .62 * (browEffort + eyeEffort));
    score += .43 * (Math.min(2, effort * sensitivity) - score);

    const tense = phase === 'tense';
    const wantsChange = tense ? score < .58 : score >= 1;
    if (!wantsChange) {
      changeSince = undefined;
      return phase;
    }
    changeSince ??= now;
    if (now - changeSince >= (tense ? 220 : 120)) {
      phase = tense ? 'relaxed' : 'tense';
      changeSince = undefined;
    }
    return phase;
  }

  return { observe, loseFace, reset, get effort() { return score; } };
}

function createCameraControls({ maxFrameRate, onMode, onProgress }) {
  const toggle = document.querySelector('#cameraToggle');
  const status = document.querySelector('#cameraStatus');
  const feed = document.querySelector('#cameraFeed');
  const video = document.querySelector('#cameraVideo');
  const settings = document.querySelector('#cameraSettings');
  const meter = document.querySelector('#expressionMeter');
  const sensitivity = document.querySelector('#cameraSensitivity');
  const reset = document.querySelector('#cameraReset');
  const idleMessage = status.textContent;
  const messages = {
    looking: '目を細めて',
    calibrating: '基準を測っています。力を抜いた顔で約1秒待ってください。',
    relaxed: '目を細めて',
    tense: 'そのままキープ'
  };
  let active;
  let assets;
  let detectorPromise;

  function notice(text, phase = '') {
    if (status.textContent !== text) status.textContent = text;
    if (status.dataset.phase !== phase) status.dataset.phase = phase;
  }

  function loadScript(path) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('FaceVision/' + path, document.baseURI);
      script.onload = () => { script.remove(); resolve(); };
      script.onerror = () => { script.remove(); reject(new Error('Could not load ' + path)); };
      document.head.append(script);
    });
  }

  function readAsset(key, type) {
    const bytes = window[key].map((chunk) => {
      const raw = atob(chunk);
      const decoded = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) decoded[i] = raw.charCodeAt(i);
      return decoded;
    });
    delete window[key];
    return new Blob(bytes, { type });
  }

  async function loadAssets() {
    if (!window.FaceVision) await loadScript('Vision.js');
    const { FaceLandmarker, FilesetResolver } = window.FaceVision;
    const simd = await FilesetResolver.isSimdSupported();
    await Promise.all([
      loadScript('Landmarker.js'),
      loadScript(simd ? 'Wasm.js' : 'WasmBasic.js')
    ]);
    const wasm = readAsset('faceVisionWasm', 'application/wasm');
    const model = new Uint8Array(await readAsset('faceVisionModel', 'application/octet-stream').arrayBuffer());
    return { FaceLandmarker, wasm, model, runtime: simd ? 'Runtime.js' : 'RuntimeBasic.js' };
  }

  async function openDetector() {
    assets ??= loadAssets().catch((error) => {
      assets = undefined;
      throw error;
    });
    const { FaceLandmarker, wasm, model, runtime } = await assets;
    await loadScript(runtime);
    // A blob URL lets the local HTML open directly without a web server.
    const wasmBinaryPath = URL.createObjectURL(wasm);
    try {
      return await FaceLandmarker.createFromOptions({ wasmBinaryPath }, {
        baseOptions: { delegate: 'CPU', modelAssetBuffer: model },
        runningMode: 'VIDEO',
        numFaces: 1,
        minFaceDetectionConfidence: .42,
        minFacePresenceConfidence: .43,
        outputFaceBlendshapes: true
      });
    } finally {
      URL.revokeObjectURL(wasmBinaryPath);
    }
  }

  function detector() {
    detectorPromise ??= openDetector().catch((error) => {
      detectorPromise = undefined;
      throw error;
    });
    return detectorPromise;
  }

  function closeDetector() {
    const pending = detectorPromise;
    detectorPromise = undefined;
    pending?.then((instance) => instance.close()).catch(() => {});
  }

  function stop(text = idleMessage) {
    const session = active;
    active = undefined;
    if (session) {
      cancelAnimationFrame(session.frame);
      session.stream?.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
      feed.hidden = true;
      settings.hidden = true;
      meter.value = 0;
      toggle.textContent = 'カメラを開始';
      onMode(false);
    }
    notice(text);
  }

  function track(session, now) {
    if (active !== session) return;
    const interval = now - (session.lastFrame ?? now);
    session.lastFrame = now;
    const dt = Math.min(interval, faceSignalTimeout);
    if (document.hidden || now - session.lastCheck > faceSignalTimeout) {
      session.phase = session.expression.loseFace();
    }
    if (!document.hidden && video.readyState >= 2 && video.currentTime !== session.videoTime &&
        now - session.lastCheck >= 46) {
      session.lastCheck = now;
      session.videoTime = video.currentTime;
      try {
        const result = session.detector.detectForVideo(video, now);
        const sample = measureExpression(result, video.videoHeight / video.videoWidth);
        session.phase = session.expression.observe(sample, now, Number(sensitivity.value));
      } catch (error) {
        console.warn('Face tracking stopped.', error);
        closeDetector();
        stop('表情の検出が止まりました。もう一度カメラを開始してください。');
        return;
      }
    }
    const delta = session.phase === 'tense' ? dt / 5000 : -dt / 1000;
    session.progress = Math.max(0, Math.min(1, session.progress + delta));
    onProgress(session.progress);
    const effort = Math.round(Math.min(1, session.expression.effort) * 100) / 100;
    if (meter.value !== effort) meter.value = effort;
    notice(messages[session.phase], session.phase);
    session.frame = requestAnimationFrame((time) => track(session, time));
  }

  async function start() {
    if (active) return;
    const cameraPolicy = document.permissionsPolicy || document.featurePolicy;
    if (!navigator.mediaDevices?.getUserMedia || cameraPolicy?.allowsFeature('camera') === false) {
      notice('この表示ではカメラを使えません。Index.html をChromeのタブで直接開いてください。', 'blocked');
      return;
    }
    const session = {
      expression: createExpressionTracker(),
      phase: 'looking',
      progress: 0,
      videoTime: -1,
      lastCheck: -Infinity
    };
    active = session;
    toggle.textContent = 'カメラを停止';
    onMode(true);
    notice('カメラの許可を待っています…');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: maxFrameRate, max: maxFrameRate }
        }
      });
      if (active !== session) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      session.stream = stream;
      for (const track of stream.getVideoTracks()) {
        track.addEventListener('ended', () => {
          if (active === session) stop('カメラの接続が切れました。');
        });
      }
      video.srcObject = stream;
      await video.play();
      if (active !== session) return;
      feed.hidden = false;
      notice('表情の検出を準備しています…');
      session.detector = await detector();
      if (active !== session) return;
      settings.hidden = false;
      session.frame = requestAnimationFrame((time) => track(session, time));
    } catch (error) {
      if (active !== session) return;
      console.warn('Could not start face tracking.', error);
      if (error.name === 'NotAllowedError') stop('ブラウザーでカメラを許可してから、もう一度お試しください。');
      else if (error.name === 'NotFoundError') stop('カメラが見つかりませんでした。');
      else if (error.name === 'NotReadableError') stop('カメラを開けませんでした。端末のカメラ設定と他のアプリの使用状況を確認してください。');
      else if (session.stream) stop('表情の検出を起動できませんでした。');
      else stop('カメラに接続できませんでした。');
    }
  }

  toggle.addEventListener('click', () => {
    if (active) stop();
    else start();
  });
  reset.addEventListener('click', () => {
    if (!active?.detector) return;
    active.phase = active.expression.reset();
    active.progress = 0;
    meter.value = 0;
    onProgress(0);
    notice('力を抜いた顔でカメラを見てください。', 'calibrating');
  });
  window.addEventListener('pagehide', () => {
    stop();
    closeDetector();
  });
  return {
    startOnLoad() {
      toggle.disabled = false;
      start();
    }
  };
}
