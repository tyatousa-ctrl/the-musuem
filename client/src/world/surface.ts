import * as THREE from 'three';
import type { QualityTier } from '../core/config';
import { hasHeight, heightTexture, photoSurface, proceduralNormal, type HeightKey, type TexKey } from './textures';

/**
 * Surface shading for the baked, unlit world materials: normal maps, per-pixel
 * displacement and a polished-surface highlight.
 *
 * World surfaces are large low-poly faces with lighting baked into vertex
 * colours (sink.ts), so everything here happens in the fragment shader:
 *   1. Parallax occlusion mapping from a height map, so joints and carvings
 *      sink into the surface and shift with the viewpoint (desktop only).
 *   2. A tangent-space normal map (photo-scanned where a photo surface exists,
 *      else baked from the procedural height map), shaded against a fixed
 *      skylight direction: bevels facing up catch light, undersides darken.
 *   3. A highlight and grazing sheen on polished surfaces (marble, terrazzo,
 *      parquet, varnished wood, silk damask) that follows the normal map.
 *   4. Soft self-shadowing in joints (desktop only).
 * No extra geometry or draw calls. Quest gets 2 and 3 (two or three texture
 * reads). Silhouettes do not change. See docs/DECISIONS.md.
 */

/** relief: strength of normal-map shading. spec/shine: skylight highlight. fresnel: grazing sheen. */
interface Look { relief: number; spec: number; shine: number; fresnel: number }
const MATTE: Look = { relief: 0.9, spec: 0.03, shine: 10, fresnel: 0 };
const LOOKS: Partial<Record<TexKey, Look>> = {
  limestone: { relief: 1.0, spec: 0.04, shine: 12, fresnel: 0 },
  sandstone: { relief: 1.1, spec: 0.02, shine: 8, fresnel: 0 },
  marble: { relief: 0.8, spec: 0.3, shine: 80, fresnel: 0.14 },
  terrazzo: { relief: 0.7, spec: 0.2, shine: 60, fresnel: 0.1 },
  parquet: { relief: 0.9, spec: 0.18, shine: 45, fresnel: 0.1 },
  wood: { relief: 0.9, spec: 0.12, shine: 35, fresnel: 0.05 },
  damask: { relief: 1.0, spec: 0.1, shine: 16, fresnel: 0.04 },
  plaster: { relief: 0.8, spec: 0.02, shine: 8, fresnel: 0 },
  block: { relief: 0.9, spec: 0.04, shine: 14, fresnel: 0 },
  concrete: { relief: 0.8, spec: 0.03, shine: 10, fresnel: 0 },
  asphalt: { relief: 0.8, spec: 0.02, shine: 8, fresnel: 0 },
  bone: { relief: 0.9, spec: 0.06, shine: 20, fresnel: 0 },
};
/** Joint depth (metres) for procedural height maps, used when there is no photo surface. */
const PROC_DEPTH: Record<HeightKey, number> = { limestone: 0.03, marble: 0.008, sandstone: 0.035, block: 0.014, concrete: 0.006 };
/** Materials that never get surface shading. */
const SKIP = new Set<TexKey>(['facade', 'foliage']);

interface Quality { steps: number; shadowSteps: number; normals: boolean; parallax: boolean }
let quality: Quality = { steps: 16, shadowSteps: 6, normals: true, parallax: true };

/** Call before the world is built (materials are created lazily during the build). */
export function setSurfaceQuality(tier: QualityTier, opts: { noDisp?: boolean; noNormal?: boolean } = {}) {
  const q: Quality =
    tier === 'quest' ? { steps: 0, shadowSteps: 0, normals: true, parallax: false }
    : tier === 'desktop-high' ? { steps: 32, shadowSteps: 10, normals: true, parallax: true }
    : { steps: 16, shadowSteps: 6, normals: true, parallax: true };
  if (opts.noDisp) { q.parallax = false; q.steps = 0; q.shadowSteps = 0; }
  if (opts.noNormal) q.normals = false;
  quality = q;
}

/** Skylight direction (towards the light) used for relief and highlights. Shared by all materials. */
const lightDir = new THREE.Vector3(0.35, 0.88, 0.3).normalize();

export function applySurface(mat: THREE.MeshBasicMaterial, key: TexKey, metres: number) {
  if (!mat.map || SKIP.has(key)) return;
  const photo = photoSurface(key);
  const look = LOOKS[key] ?? MATTE;
  const normalMap = !quality.normals ? null
    : photo ? photo.nor
    : hasHeight(key) ? proceduralNormal(key, PROC_DEPTH[key], metres)
    : null;
  const heightMap = photo ? photo.hgt : hasHeight(key) ? heightTexture(key) : undefined;
  const depth = photo ? photo.depth ?? 0 : hasHeight(key) ? PROC_DEPTH[key] : 0;
  const parallax = quality.parallax && !!heightMap && depth > 0;
  if (!normalMap && !parallax && look.spec === 0) return;

  const steps = parallax ? quality.steps : 0;
  const shadowSteps = parallax ? quality.shadowSteps : 0;
  const hasHeightMap = parallax ? 1 : 0;
  const hasNormal = normalMap ? 1 : 0;
  const uniforms = {
    uSurfNormal: { value: normalMap },
    uSurfHeight: { value: heightMap ?? null },
    uSurfDepth: { value: depth },
    uSurfScale: { value: 1 / metres },          // texture units per metre
    uSurfRelief: { value: look.relief },
    uSurfSpec: { value: new THREE.Vector3(look.spec, look.shine, look.fresnel) },
    uSurfLight: { value: lightDir },
    uSurfFar: { value: 22 },                     // metres; parallax fades out beyond this
  };
  mat.defines = { ...(mat.defines ?? {}), SURF_STEPS: steps, SURF_SHADOW_STEPS: shadowSteps, SURF_HEIGHT: hasHeightMap, SURF_NORMAL: hasNormal };
  mat.customProgramCacheKey = () => `surf-${steps}-${shadowSteps}-${hasHeightMap}-${hasNormal}`;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSurfPos;\nvarying vec3 vSurfNor;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n  vSurfPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\n  vSurfNor = normalize(mat3(modelMatrix) * normal);');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_DECL}`)
      .replace('#include <map_fragment>', FRAG_MAP);
  };
  mat.needsUpdate = true;
}

const FRAG_DECL = /* glsl */ `
varying vec3 vSurfPos;
varying vec3 vSurfNor;
uniform sampler2D uSurfNormal;
uniform sampler2D uSurfHeight;
uniform float uSurfDepth, uSurfScale, uSurfRelief, uSurfFar;
uniform vec3 uSurfSpec;
uniform vec3 uSurfLight;
`;

// Replaces three's map_fragment. The tangent frame matches sink.ts worldUV():
// UVs are a box projection picked by the dominant normal axis.
const FRAG_MAP = /* glsl */ `
#ifdef USE_MAP
  vec3 dN = normalize(vSurfNor);
  vec3 aN = abs(dN);
  vec3 dT, dB;
  if (aN.y >= aN.x && aN.y >= aN.z) { dT = vec3(1.0, 0.0, 0.0); dB = vec3(0.0, 0.0, 1.0); }
  else if (aN.x >= aN.z) { dT = vec3(0.0, 0.0, 1.0); dB = vec3(0.0, 1.0, 0.0); }
  else { dT = vec3(1.0, 0.0, 0.0); dB = vec3(0.0, 1.0, 0.0); }
  vec2 gx = dFdx(vMapUv), gy = dFdy(vMapUv);
  vec2 dUv = vMapUv;
  vec3 V = normalize(cameraPosition - vSurfPos);
  float dist = length(cameraPosition - vSurfPos);
  vec3 L = normalize(uSurfLight);
  #if SURF_STEPS > 0
  {
    vec3 vTS = vec3(dot(V, dT), dot(V, dB), dot(V, dN));
    float fade = (1.0 - smoothstep(uSurfFar * 0.6, uSurfFar, dist)) * smoothstep(0.04, 0.15, vTS.z);
    vec2 P = vTS.xy / max(vTS.z, 0.25) * uSurfDepth * uSurfScale * fade;
    float layer = 1.0 / float(SURF_STEPS);
    vec2 stepUv = P * layer;
    float cur = 1.0;
    vec2 uv = vMapUv;
    float h = textureGrad(uSurfHeight, uv, gx, gy).r;
    for (int i = 0; i < SURF_STEPS; i++) {
      if (h >= cur) break;
      cur -= layer;
      uv -= stepUv;
      h = textureGrad(uSurfHeight, uv, gx, gy).r;
    }
    vec2 prevUv = uv + stepUv;
    float after = h - cur;
    float before = textureGrad(uSurfHeight, prevUv, gx, gy).r - (cur + layer);
    float w = after / min(after - before, -1e-4);
    dUv = mix(uv, prevUv, clamp(w, 0.0, 1.0));
  }
  #endif
  vec4 sampledDiffuseColor = textureGrad(map, dUv, gx, gy);
  diffuseColor *= sampledDiffuseColor;

  vec3 pN = dN;
  #if SURF_NORMAL
  {
    vec3 tn = textureGrad(uSurfNormal, dUv, gx, gy).xyz * 2.0 - 1.0;
    pN = normalize(dT * tn.x + dB * tn.y + dN * max(tn.z, 0.05));
  }
  #endif
  float lit = clamp(1.0 + uSurfRelief * 1.6 * (dot(pN, L) - dot(dN, L)), 0.45, 1.6);
  float cavity = 1.0;
  float shadow = 1.0;
  #if SURF_HEIGHT
  {
    float dH = textureGrad(uSurfHeight, dUv, gx, gy).r;
    cavity = mix(1.0 - 0.38 * uSurfRelief, 1.0, smoothstep(0.05, 0.88, dH));
    #if SURF_SHADOW_STEPS > 0
    vec3 lTS = vec3(dot(L, dT), dot(L, dB), dot(L, dN));
    if (lTS.z > 0.05 && dist < uSurfFar) {
      vec2 Ps = lTS.xy / max(lTS.z, 0.3) * uSurfDepth * uSurfScale;
      float occ = 0.0;
      for (int i = 1; i <= SURF_SHADOW_STEPS; i++) {
        float t = float(i) / float(SURF_SHADOW_STEPS);
        float rayH = dH + (1.0 - dH) * t;
        float sh = textureGrad(uSurfHeight, dUv + Ps * (1.0 - dH) * t, gx, gy).r;
        occ = max(occ, (sh - rayH) * (1.0 - t) * 6.0);
      }
      shadow = 1.0 - 0.45 * clamp(occ, 0.0, 1.0) * (1.0 - smoothstep(uSurfFar * 0.6, uSurfFar, dist));
    }
    #endif
  }
  #endif
  // Polished surfaces: a skylight highlight and a grazing sheen, both following the normal map.
  vec3 R = reflect(-V, pN);
  float hl = pow(max(dot(R, L), 0.0), uSurfSpec.y) * (uSurfSpec.y + 8.0) / 25.13;
  float fres = pow(1.0 - max(dot(pN, V), 0.0), 5.0);
  vec3 sheen = vec3(1.0, 0.97, 0.9) * (uSurfSpec.x * hl + uSurfSpec.z * fres) * shadow * cavity;
  diffuseColor.rgb = diffuseColor.rgb * lit * cavity * shadow + sheen;
#endif
`;
