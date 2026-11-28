import * as THREE from 'three';
import { placeFrontLabels, type IcebergView } from './view.js';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { createItemText } from './item-text.js';
import { arrangeItems, slugFromQuery, type IcebergItem } from './item-data.js';

type Placement = { item: IcebergItem; position: THREE.Vector3; angle: number };
type Label = Placement & { element: HTMLElement; button: HTMLButtonElement; details: HTMLElement; width: number; height: number; detailHeight: number };
let labelSetId = 0;

// Support the catalogue's inline code without interpreting arbitrary HTML.
function appendText(element: HTMLElement, text: string, atomicWords = false) {
  text.split(/(`[^`]+`)/g).forEach(part => {
    if (part.startsWith('`') && part.endsWith('`')) {
      const code = document.createElement('code');
      code.textContent = part.slice(1, -1);
      element.append(code);
    } else if (atomicWords) {
      part.split(/(\s+)/).filter(Boolean).forEach(token => {
        if (/^\s+$/.test(token)) element.append(document.createTextNode(token));
        else {
          const word = document.createElement('span');
          word.textContent = token;
          element.append(word);
        }
      });
    } else element.append(document.createTextNode(part));
  });
}

export function createItemLabels(
  host: HTMLElement,
  scene: THREE.Scene,
  sourceItems: readonly IcebergItem[],
  navigate: (position: THREE.Vector3, angle: number, instant: boolean) => void,
  setVerticalRange: (
    minimum: number,
    maximum: number,
    positions: readonly THREE.Vector3[],
  ) => void,
  options: {
    view: IcebergView;
    aboveWaterLabelStretch: number;
    ariaLabel: string;
    deepestLabelSpan: () => number;
    initialItem?: string;
    syncUrl: boolean;
  },
) {
  let view = options.view;
  const instanceId = ++labelSetId;
  const layer = document.createElement('section');
  layer.className = 'iceberg-viewer__item-layer';
  layer.setAttribute('aria-label', options.ariaLabel);
  const status = document.createElement('div');
  status.className = 'iceberg-viewer__item-status';
  status.setAttribute('role', 'status');
  status.hidden = true;
  const items = [...sourceItems];
  let labels: Label[] = [];
  let narrowArcLayout = false;
  let mesh: THREE.Object3D | undefined;
  let bounds: THREE.Box3 | undefined;
  let waterLevel = 0;
  let pinned: string | null = null;
  let preview: string | null = null;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = true;
  let navigating = false;
  let initialNavigation = true;
  const lastMatrix = new THREE.Matrix4();
  let lastWidth = 0, lastHeight = 0;
  const projected = new THREE.Vector3();
  const text = createItemText(scene);
  const visibilityRay = new THREE.Raycaster();
  visibilityRay.firstHitOnly = true;
  const rayPoint = new THREE.Vector3();
  const rayDirection = new THREE.Vector3();
  const intersections: THREE.Intersection[] = [];

  function rebuildText() {
    // A centered column can use its available horizontal space instead of
    // wrapping long names into the neighboring row.
    if (view === 'list') layer.style.setProperty('--iceberg-item-width', `${Math.min(440, Math.max(160, host.clientWidth - 32))}px`);
    else layer.style.removeProperty('--iceberg-item-width');
    // Measure every name, including offscreen ones, without exposing the DOM.
    layer.style.visibility = 'hidden';
    labels.forEach(label => { label.element.hidden = false; });
    text.rebuild(labels);
    layer.style.visibility = '';
    dirty = true;
  }
  const measuredLabels = new WeakMap<Element, Label>();
  const measurements = new ResizeObserver(entries => {
    for (const entry of entries) {
      const label = measuredLabels.get(entry.target);
      const box = entry.borderBoxSize[0];
      if (label && entry.target === label.details && box?.blockSize) {
        if (label.detailHeight !== box.blockSize) { label.detailHeight = box.blockSize; dirty = true; }
        continue;
      }
      if (label && box?.inlineSize && (label.width !== box.inlineSize || label.height !== box.blockSize)) {
        label.width = box.inlineSize; label.height = box.blockSize; dirty = true;
      }
    }
  });

  function updateExpansion() {
    const active = pinned ?? preview;
    const activeIndex = active ? labels.findIndex(label => label.item.slug === active) : -1;
    text.setHiddenIndex(activeIndex);
    for (const label of labels) {
      const expanded = label.item.slug === active;
      label.element.classList.toggle('is-pinned', label.item.slug === pinned);
      if (label.details.hidden === expanded) {
        label.element.classList.toggle('is-expanded', expanded);
        label.button.setAttribute('aria-expanded', String(expanded));
        label.details.hidden = !expanded;
      }
    }
    dirty = true;
  }

  function itemUrl(slug: string | null) {
    const url = new URL(window.location.href);
    url.searchParams.delete('item');
    for (const item of items) if (url.searchParams.get(item.slug) === '') url.searchParams.delete(item.slug);
    url.hash = slug ? `#${slug}` : '';
    return url;
  }

  function writeUrl(slug: string | null) {
    if (!options.syncUrl) return;
    const url = itemUrl(slug);
    if (url.href !== window.location.href) history.pushState(null, '', url);
  }

  function close() {
    pinned = null;
    preview = null;
    clearTimeout(leaveTimer);
    writeUrl(null);
    updateExpansion();
  }

  function restoreUrl() {
    if (!labels.length) return;
    const slug = options.syncUrl
      ? slugFromQuery(location.search, new Set(items.map(item => item.slug)), location.hash)
      : options.initialItem ?? null;
    const label = labels.find(label => label.item.slug === slug);
    pinned = label?.item.slug ?? null;
    preview = null;
    status.hidden = !slug || !!label;
    status.textContent = label || !slug ? '' : `This iceberg has no item named “${slug}”.`;
    if (label) {
      navigate(label.position, label.angle, initialNavigation);
    }
    initialNavigation = false;
    updateExpansion();
  }

  function rebuild(restoreSelection = true) {
    if (!mesh || !bounds || !items.length) return;
    const box = bounds;
    const center = box.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const radius = Math.hypot(size.x, size.z);
    const ray = new THREE.Raycaster();
    const direction = new THREE.Vector3();
    measurements.disconnect();
    layer.replaceChildren();
    let placements = arrangeItems(
      items,
      waterLevel,
      bounds.max.y,
      bounds.min.y,
      options.aboveWaterLabelStretch,
      options.deepestLabelSpan(),
    );
    if (view !== 'orbit') placements = placeFrontLabels(placements, view);
    labels = placements.map(({ item, y, angle }) => {
      direction.set(Math.sin(angle), 0, Math.cos(angle));
      const origin = new THREE.Vector3(center.x, y, center.z).addScaledVector(direction, radius);
      ray.set(origin, direction.clone().negate());
      // One-time mesh queries, never per animation frame.
      const hit = y >= box.min.y ? ray.intersectObject(mesh!, true)[0] : undefined;
      const above = Math.max(0, y - box.max.y);
      const below = Math.max(0, box.min.y - y);
      const upperSpread = item.obscurity_bucket === 1
        ? 1.7 + THREE.MathUtils.clamp((y - waterLevel) / Math.max(1, box.max.y - waterLevel), 0, 1) * 0.8
        : 1.15;
      // Beyond either end of the mesh, continue the silhouette as a broad
      // ring/cone so those labels retain the spacing the shell provided.
      const fallbackRadius = below > 0
        ? size.x * 0.34 + below * 0.16
        : size.x * (0.29 + Math.min(above, 2) * 0.04);
      const position = view === 'list'
        ? new THREE.Vector3(center.x, y, box.max.z + 1.15)
        : hit ? hit.point.clone().addScaledVector(direction, upperSpread)
        : new THREE.Vector3(center.x, y, center.z).addScaledVector(direction, fallbackRadius);

      const element = document.createElement('article');
      element.className = 'iceberg-viewer__item';
      element.hidden = true;
      element.dataset.slug = item.slug;
      element.dataset.bucket = String(item.obscurity_bucket);
      element.dataset.worldY = String(position.y);
      element.dataset.angle = String(angle);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'iceberg-viewer__item-name';
      button.setAttribute('aria-expanded', 'false');
      button.setAttribute('aria-controls', `iceberg-${instanceId}-detail-${item.slug}`);
      appendText(button, item.name, true);

      const details = document.createElement('div');
      details.id = `iceberg-${instanceId}-detail-${item.slug}`;
      details.className = 'iceberg-viewer__item-details';
      details.hidden = true;
      const title = document.createElement('h3');
      title.className = 'iceberg-viewer__item-detail-title';
      appendText(title, item.name);
      const description = document.createElement('p');
      appendText(description, item.short_description);
      const footer = document.createElement('div');
      footer.className = 'iceberg-viewer__item-footer';
      const source = document.createElement('a');
      source.href = item.url;
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      source.textContent = 'Read source';
      source.setAttribute('aria-label', `Source for ${item.name.replaceAll('`', '')} (opens in a new tab)`);
      const permalink = document.createElement('a');
      permalink.className = 'iceberg-viewer__item-permalink';
      permalink.href = itemUrl(item.slug).href;
      permalink.title = 'Copy link';
      permalink.setAttribute('aria-label', `Copy permalink for ${item.name.replaceAll('`', '')}`);
      const linkIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      linkIcon.classList.add('iceberg-viewer__item-permalink-icon');
      linkIcon.setAttribute('viewBox', '0 0 24 24');
      linkIcon.setAttribute('width', '16');
      linkIcon.setAttribute('height', '16');
      linkIcon.setAttribute('fill', 'none');
      linkIcon.setAttribute('stroke', 'currentColor');
      linkIcon.setAttribute('stroke-width', '2');
      linkIcon.setAttribute('stroke-linecap', 'round');
      linkIcon.setAttribute('stroke-linejoin', 'round');
      linkIcon.setAttribute('aria-hidden', 'true');
      for (const d of [
        'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71',
        'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
      ]) {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        linkIcon.append(path);
      }
      const checkIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      checkIcon.classList.add('iceberg-viewer__item-permalink-check');
      checkIcon.setAttribute('viewBox', '0 0 24 24');
      checkIcon.setAttribute('width', '16');
      checkIcon.setAttribute('height', '16');
      checkIcon.setAttribute('fill', 'none');
      checkIcon.setAttribute('stroke', 'currentColor');
      checkIcon.setAttribute('stroke-width', '2');
      checkIcon.setAttribute('stroke-linecap', 'round');
      checkIcon.setAttribute('stroke-linejoin', 'round');
      checkIcon.setAttribute('aria-hidden', 'true');
      const checkPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      checkPath.setAttribute('d', 'M20 6 9 17l-5-5');
      checkIcon.append(checkPath);
      let copyTimer: ReturnType<typeof setTimeout> | undefined;
      function markCopied() {
        permalink.classList.add('is-copied');
        permalink.title = 'Copied!';
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          permalink.classList.remove('is-copied');
          permalink.title = 'Copy link';
        }, 1500);
      }
      function copyFallback(text: string) {
        const input = document.createElement('textarea');
        input.value = text;
        input.setAttribute('readonly', '');
        input.style.position = 'fixed';
        input.style.opacity = '0';
        document.body.append(input);
        input.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch { ok = false; }
        input.remove();
        return ok;
      }
      permalink.addEventListener('click', event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const url = itemUrl(item.slug).href;
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(url).then(markCopied, () => {
            if (copyFallback(url)) markCopied();
            else writeUrl(item.slug);
          });
        } else if (copyFallback(url)) {
          markCopied();
        } else {
          writeUrl(item.slug);
        }
      });
      permalink.append(linkIcon, checkIcon);
      footer.append(source, permalink);
      details.append(title, description, footer);
      element.append(button, details);
      element.addEventListener('pointerenter', event => {
        if (event.pointerType === 'touch' || navigating) return;
        clearTimeout(leaveTimer);
        if (!pinned) { preview = item.slug; updateExpansion(); }
      });
      element.addEventListener('pointerleave', () => {
        leaveTimer = setTimeout(() => { if (!pinned) { preview = null; updateExpansion(); } }, 160);
      });
      button.addEventListener('focus', () => {
        if (!pinned) { preview = item.slug; updateExpansion(); }
      });
      element.addEventListener('focusout', event => {
        if (!element.contains(event.relatedTarget as Node) && !pinned) { preview = null; updateExpansion(); }
      });
      function pinItem() {
        pinned = item.slug;
        preview = null;
        writeUrl(pinned);
        updateExpansion();
      }
      button.addEventListener('click', () => {
        if (pinned === item.slug) close();
        else pinItem();
      });
      details.addEventListener('click', event => {
        if ((event.target as Element).closest('a, button')) return;
        if (pinned !== item.slug) pinItem();
      });
      layer.append(element);
      const label = { item, angle, position, element, button, details, width: 210, height: 44, detailHeight: 260 };
      measuredLabels.set(button, label);
      measurements.observe(button);
      measuredLabels.set(details, label);
      measurements.observe(details);
      return label;
    });
    narrowArcLayout = view === 'arc' && (host.clientWidth || 1100) <= 600;
    if (narrowArcLayout) {
      const maxX = 3.9;
      const minX = 3.65;
      const minY = 1.65;
      for (let pass = 0; pass < 24; pass++) {
        for (let i = 0; i < labels.length; i++) {
          for (let j = i + 1; j < labels.length; j++) {
            const a = labels[i].position;
            const b = labels[j].position;
            const dx = a.x - b.x;
            const dy = a.y - b.y;
            if (Math.abs(dx) >= minX || Math.abs(dy) >= minY) continue;
            const overlapX = minX - Math.abs(dx);
            const dirX = dx === 0 ? (i % 2 === 0 ? -1 : 1) : Math.sign(dx);
            const pushX = Math.min(overlapX * 0.55, 0.7);
            a.x = THREE.MathUtils.clamp(a.x + dirX * pushX, center.x - maxX, center.x + maxX);
            b.x = THREE.MathUtils.clamp(b.x - dirX * pushX, center.x - maxX, center.x + maxX);
          }
        }
      }
    }
    setVerticalRange(
      Math.min(...labels.map(label => label.position.y)),
      Math.max(...labels.map(label => label.position.y)),
      labels.map(label => label.position.clone()),
    );
    rebuildText();
    if (restoreSelection) restoreUrl();
    else {
      updateExpansion();
      focusPinned();
    }
    dirty = true;
  }

  function focusPinned() {
    const active = labels.find(label => label.item.slug === pinned);
    if (active) navigate(active.position, active.angle, true);
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === 'Escape') close();
  }
  let outsideDown: { x: number; y: number } | null = null;
  function isInsideActiveOrControl(target: EventTarget | null) {
    return Boolean(
      target
      && 'closest' in target
      && typeof target.closest === 'function'
      && (target.closest('.iceberg-viewer__item.is-pinned')
        || target.closest('.iceberg-viewer__view-selector')),
    );
  }
  function onOutsidePointerDown(event: PointerEvent) {
    if (!pinned || event.button > 0 || isInsideActiveOrControl(event.target)) {
      outsideDown = null;
      return;
    }
    outsideDown = { x: event.clientX, y: event.clientY };
  }
  function onOutsidePointerUp(event: PointerEvent) {
    const down = outsideDown;
    outsideDown = null;
    if (!down || !pinned || isInsideActiveOrControl(event.target)) return;
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) < 6) close();
  }
  // Finish initialization before attaching DOM, so a failed constructor (for
  // example ResizeObserver) cannot leave an unowned layer in the host.
  host.append(layer, status);
  if (options.syncUrl) {
    window.addEventListener('popstate', restoreUrl);
    window.addEventListener('hashchange', restoreUrl);
  }
  function onWindowScroll() {
    if (pinned || preview) dirty = true;
  }
  window.addEventListener('keydown', onKey);
  window.addEventListener('scroll', onWindowScroll, { passive: true });
  window.visualViewport?.addEventListener('scroll', onWindowScroll);
  document.addEventListener('pointerdown', onOutsidePointerDown, true);
  document.addEventListener('pointerup', onOutsidePointerUp, true);

  return {
    focusPinned,
    setNavigating(active: boolean) {
      navigating = active;
      if (active && preview) {
        preview = null;
        clearTimeout(leaveTimer);
        updateExpansion();
      }
    },
    setView(next: IcebergView) {
      view = next;
      preview = null;
      clearTimeout(leaveTimer);
      rebuild(false);
    },
    setIceberg(object: THREE.Object3D, box: THREE.Box3, water: number) {
      mesh = object;
      object.traverse(child => {
        if (child instanceof THREE.Mesh) {
          child.geometry.boundsTree ??= new MeshBVH(child.geometry, { indirect: true });
          child.raycast = acceleratedRaycast;
        }
      });
      bounds = box.clone();
      waterLevel = water;
      rebuild();
    },
    update(camera: THREE.PerspectiveCamera, width: number, height: number) {
      if (view === 'arc' && labels.length && (width <= 600) !== narrowArcLayout) rebuild(false);
      const resized = width !== lastWidth || height !== lastHeight;
      if (!dirty && !resized && lastMatrix.equals(camera.matrixWorld)) return;
      if (resized && labels.length) rebuildText();
      dirty = false;
      lastWidth = width; lastHeight = height;
      if (resized) layer.style.setProperty('--iceberg-card-width', `${Math.min(320, Math.max(160, width - 32))}px`);
      lastMatrix.copy(camera.matrixWorld);
      text.resize(width, height);
      function clearAt(x: number, y: number, depth: number) {
        rayPoint.set(x / width * 2 - 1, 1 - y / height * 2, depth).unproject(camera);
        rayDirection.subVectors(rayPoint, camera.position);
        visibilityRay.far = Math.max(0, rayDirection.length() - 0.015);
        visibilityRay.set(camera.position, rayDirection.normalize());
        intersections.length = 0;
        if (mesh) visibilityRay.intersectObject(mesh, true, intersections);
        return intersections.length === 0;
      }
      let visibleTop = 12;
      let visibleBottom = height - 12;
      if (pinned || preview) {
        const hostTop = host.getBoundingClientRect().top;
        const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
        visibleTop = Math.max(12, 12 - hostTop);
        visibleBottom = Math.min(height - 12, viewportHeight - hostTop - 12);
      }
      for (const label of labels) {
        projected.copy(label.position).project(camera);
        const x = (projected.x + 1) * width / 2;
        const y = (1 - projected.y) * height / 2;
        const inFrame = projected.z > -1 && projected.z < 1
          && x + label.width / 2 > 0 && x - label.width / 2 < width
          && y - 16 + label.height > 0 && y - 16 < height;
        // These rays govern hit targets only. Visual clipping is per-pixel in
        // the GPU depth buffer: no angular, crowding, or viewport inset cutoff.
        const exposed = inFrame && clearAt(x, y - 16 + label.height / 2, projected.z);
        if (label.element.hidden === exposed) label.element.hidden = !exposed;
        if (!exposed) continue;
        const transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`;
        if (label.element.style.transform !== transform) label.element.style.transform = transform;
        if (label.details.hidden) continue;
        const halfCard = Math.min(320, width - 32) / 2;
        const cardX = THREE.MathUtils.clamp(x, halfCard + 16, width - halfCard - 16) - x;
        label.element.style.setProperty('--card-offset', `${cardX}px`);
        const nameTop = y - 16;
        const preferredTop = nameTop - 12;
        const cardTop = THREE.MathUtils.clamp(
          preferredTop,
          visibleTop,
          Math.max(visibleTop, visibleBottom - label.detailHeight),
        );
        label.element.style.setProperty('--card-y', `${cardTop - nameTop}px`);
      }
    },
    dispose() {
      measurements.disconnect();
      text.dispose();
      clearTimeout(leaveTimer);
      if (options.syncUrl) {
        window.removeEventListener('popstate', restoreUrl);
        window.removeEventListener('hashchange', restoreUrl);
      }
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onWindowScroll);
      window.visualViewport?.removeEventListener('scroll', onWindowScroll);
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
      document.removeEventListener('pointerup', onOutsidePointerUp, true);
      layer.remove(); status.remove();
    },
  };
}
