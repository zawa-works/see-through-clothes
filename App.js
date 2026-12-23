'use strict';

(() => {
  const {
    Box3, DirectionalLight, GLTFLoader, HemisphereLight, OrthographicCamera, Quaternion,
    Scene, Vector3, VRMLoaderPlugin, VRMUtils, WebGLRenderer
  } = Street3D;
  const studio = document.querySelector('#studio');
  const stage = studio.querySelector('.stage');
  const message = document.querySelector('#message');
  const fullscreen = document.querySelector('#fullscreen');
  const screenStatus = document.querySelector('#screenStatus');
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, .1, 10);
  const garments = [];
  const maxTransparency = 80;
  const maxFrameRate = 30;
  const frameInterval = 1000 / maxFrameRate;
  let renderer;
  let ready = false;
  let queued = false;
  let nextFrameAt = 0;
  let bounds;
  let strength = 0;
  let angle = 0;
  let drag;

  const fill = new HemisphereLight(0xe9edf9, 0xc0a6af, 1.6);
  const key = new DirectionalLight(0xffeee5, 1.9);
  key.position.set(-2, 4, 4);
  const rim = new DirectionalLight(0xf0d5ed, .85);
  rim.position.set(2, 3, -3);
  scene.add(fill, key, rim);

  const cameraControls = createCameraControls({
    maxFrameRate,
    onMode() {
      setStrength(0);
    },
    onProgress(progress) {
      setStrength(maxTransparency * progress);
    }
  });

  function poseArms(avatar) {
    const parentRotation = new Quaternion();
    const rotation = new Quaternion();
    const shoulder = new Vector3();
    const direction = new Vector3();
    const lowered = new Vector3();
    for (const side of ['left', 'right']) {
      const upper = avatar.humanoid.getNormalizedBoneNode(side + 'UpperArm');
      const lower = avatar.humanoid.getNormalizedBoneNode(side + 'LowerArm');
      upper.getWorldPosition(shoulder);
      lower.getWorldPosition(direction).sub(shoulder).normalize();
      lowered.set(Math.sign(direction.x) * .38, -.92, .09).normalize();
      rotation.setFromUnitVectors(direction, lowered);
      upper.parent.getWorldQuaternion(parentRotation);
      upper.quaternion.premultiply(parentRotation.clone().invert().multiply(rotation).multiply(parentRotation));
    }
  }

  const outerwear = /_(Tops|Bottoms)_\d+_CLOTH/;

  function fadeMaterial(material) {
    if (!outerwear.test(material.name)) return material;
    const faded = material.clone();
    faded.transparent = true;
    faded.depthWrite = false;
    faded.visible = !material.isOutline;
    return faded;
  }

  function prepareGarments(avatar) {
    avatar.scene.traverse((object) => {
      if (!object.isMesh) return;
      object.frustumCulled = false;
      const original = object.material;
      const materials = Array.isArray(original) ? original : [original];
      if (!materials.some((material) => outerwear.test(material.name))) return;
      const faded = materials.map(fadeMaterial);
      garments.push({
        object,
        original,
        skirt: materials.some((material) => /_Bottoms_\d+_CLOTH/.test(material.name)),
        faded: Array.isArray(original) ? faded : faded[0],
        pairs: faded.flatMap((material, index) => (
          material === materials[index] ? [] : [[materials[index], material]]
        ))
      });
    });
  }

  function applyFade(amount) {
    const opacity = 1 - amount / 100;
    for (const garment of garments) {
      garment.object.material = amount === 0 ? garment.original : garment.faded;
      if (amount === 0) continue;
      for (const [original, faded] of garment.pairs) {
        faded.opacity = original.opacity * opacity;
        faded.visible = !faded.isOutline && opacity > 0;
        // Keep the same texture cutout as the opacity changes.
        faded.alphaTest = original.alphaTest * Math.max(opacity, .001);
        if (faded.isMToonMaterial) faded.update(0);
      }
    }
  }

  function draw(now) {
    // Frame timestamps can be rounded by the browser.
    if (now + .1 < nextFrameAt) {
      requestAnimationFrame(draw);
      return;
    }
    queued = false;
    if (!ready) return;
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 1.6, Math.sqrt(2300000 / (width * height)));
    const w = Math.round(width * ratio);
    const h = Math.round(height * ratio);
    if (renderer.domElement.width !== w || renderer.domElement.height !== h) {
      renderer.setSize(w, h, false);
    }

    const aspect = width / height;
    const target = (bounds.head + bounds.hem) / 2;
    // A level camera keeps the top of the head and the hem aligned as the view turns.
    const vertical = (bounds.head - bounds.hem) * 1.02;
    camera.top = vertical / 2;
    camera.bottom = -camera.top;
    camera.right = camera.top * aspect;
    camera.left = -camera.right;
    camera.updateProjectionMatrix();
    camera.position.set(Math.sin(angle) * 3, target, Math.cos(angle) * 3);
    camera.lookAt(0, target, 0);

    nextFrameAt = Math.max(now, nextFrameAt) + frameInterval;
    applyFade(strength);
    renderer.render(scene, camera);
  }

  function invalidate() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(draw);
  }

  function setStrength(value) {
    const rounded = Math.round(Math.max(0, Math.min(maxTransparency, value)));
    if (strength === rounded) return;
    strength = rounded;
    invalidate();
  }

  function inFullscreen() {
    return (document.fullscreenElement || document.webkitFullscreenElement) === studio;
  }

  function syncFullscreen() {
    const active = inFullscreen();
    const label = active ? '全画面を解除' : '全画面にする';
    fullscreen.setAttribute('aria-pressed', String(active));
    fullscreen.setAttribute('aria-label', label);
    fullscreen.title = label;
    screenStatus.hidden = true;
    invalidate();
  }

  fullscreen.addEventListener('click', async () => {
    screenStatus.hidden = true;
    const enter = studio.requestFullscreen || studio.webkitRequestFullscreen;
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    try {
      if (inFullscreen() && exit) {
        await exit.call(document);
        return;
      }
      if (enter && document.fullscreenEnabled !== false) {
        await enter.call(studio);
        return;
      }
    } catch {
      // Show the same guidance when the host blocks a fullscreen request.
    }
    screenStatus.textContent = 'ブラウザーのタブで直接開くと全画面にできます。';
    screenStatus.hidden = false;
  });
  document.addEventListener('fullscreenchange', syncFullscreen);
  document.addEventListener('webkitfullscreenchange', syncFullscreen);

  stage.addEventListener('pointerdown', (event) => {
    if (!ready || drag || event.button !== 0) return;
    screenStatus.hidden = true;
    drag = { pointer: event.pointerId, x: event.clientX, angle };
    stage.setPointerCapture(event.pointerId);
    stage.dataset.dragging = '';
  });
  stage.addEventListener('pointermove', (event) => {
    if (event.pointerId !== drag?.pointer) return;
    angle = drag.angle + (event.clientX - drag.x) * .012;
    invalidate();
  });
  stage.addEventListener('lostpointercapture', (event) => {
    if (event.pointerId !== drag?.pointer) return;
    drag = undefined;
    delete stage.dataset.dragging;
  });

  async function init() {
    try {
      renderer = new WebGLRenderer({ alpha: true, antialias: true });
      renderer.domElement.setAttribute('aria-label', 'ロックガール');
      stage.prepend(renderer.domElement);
    } catch (error) {
      message.textContent = 'WebGL 2を利用できるブラウザーで開いてください。';
      console.error(error);
      return;
    }
    try {
      const loader = new GLTFLoader();
      loader.register((parser) => new VRMLoaderPlugin(parser));
      const modelUrl = new URL('./Models/RockGirl.vrm', document.baseURI).href;
      const { userData } = await loader.loadAsync(modelUrl);
      const avatar = userData.vrm;
      VRMUtils.removeUnnecessaryVertices(avatar.scene);
      VRMUtils.rotateVRM0(avatar);
      scene.add(avatar.scene);
      avatar.scene.updateMatrixWorld(true);
      poseArms(avatar);
      avatar.update(0);
      avatar.scene.updateMatrixWorld(true);
      prepareGarments(avatar);
      const skirt = garments.find((garment) => garment.skirt);
      if (!skirt) throw new Error('The skirt mesh could not be found.');
      const avatarBox = new Box3().setFromObject(avatar.scene, true);
      const skirtBox = new Box3().setFromObject(skirt.object, true);
      bounds = { head: avatarBox.max.y, hem: skirtBox.min.y };

      ready = true;
      const observer = new ResizeObserver(invalidate);
      observer.observe(stage);
      invalidate();
      stage.dataset.ready = '';
      message.hidden = true;
      cameraControls.startOnLoad();
    } catch (error) {
      message.textContent = 'モデルを読み込めませんでした。フォルダー内の Index.html を開き直してください。';
      console.error(error);
    }
  }

  init();
})();
