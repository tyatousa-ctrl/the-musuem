import * as THREE from 'three';
import type { QualityTier } from '../core/config';
import { heightTexture, heightTextureSize, type HeightKey } from './textures';

/**
 * Per-pixel displacement for the baked, unlit world materials.
 *
 * World surfaces are large low-poly faces with lighting baked into vertex
 * colours (sink.ts), so geometric displacement (three's displacementMap) would
 * need millions of extra vertices and lit materials. Instead each stone
 * material samples a height map and:
 *   1. marches the view ray into it (parallax occlusion mapping), so joints and
 *      carvings sink into the wall and shift with the viewpoint;
 *   2. shades the relief against a fixed skylight direction (bevels facing up
 *      catch light, undersides darken) and darkens cavities;
 *   3. on desktop, marches toward the light for soft self-shadowing in joints.
 * No extra geometry or draw calls. Quest gets relief shading only (step 2).
 * Silhouettes do not change: wall edges stay flat. See docs/DECISIONS.md.
 */

/** depth: metres from face to joint bottom. relief: strength of the relief shading. */
export interface DispSpec { depth: number; relief: number }

export const DISP_SPECS: Record<HeightKey, DispSpec> = {
  limestone: { depth: 0.03, relief: 1.0 },
  marble: { depth: 0.008, relief: 0.8 },
  sandstone: { depth: 0.035, relief: 1.1 },
  block: { depth: 0.014, relief: 0.9 },
  concrete: { depth: 0.006, relief: 0.7 },
};

interface Quality { steps: number; shadowSteps: number; on: boolean }
let quality: Quality = { steps: 16, shadowSteps: 6, on: true };

/** Call before the world is built (materials are created lazily during the build). */
export function setDisplacementQuality(tier: QualityTier, disabled = false) {
  if (disabled) quality = { steps: 0, shadowSteps: 0, on: false };
  else if (tier === 'quest') quality = { steps: 0, shadowSteps: 0, on: true };
  else if (tier === 'desktop-high') quality = { steps: 32, shadowSteps: 10, on: true };
  else quality = { steps: 16, shadowSteps: 6, on: true };
}

/** Skylight direction (towards the light) used to shade relief. Shared by all materials. */
const lightDir = new THREE.Vector3(0.35, 0.88, 0.3).normalize();

export function applyDisplacement(mat: THREE.MeshBasicMaterial, key: HeightKey, metres: number) {
  if (!quality.on || !mat.map) return;
  const spec = DISP_SPECS[key];
  const uniforms = {
    uDispMap: { value: heightTexture(key) },
    uDispDepth: { value: spec.depth },
    uDispRelief: { value: spec.relief },
    uDispScale: { value: 1 / metres },          // texture units per metre
    uDispTexel: { value: 1 / heightTextureSize(key) },
    uDispLight: { value: lightDir },
    uDispFar: { value: 22 },                     // metres; parallax fades out beyond this
  };
  const { steps, shadowSteps } = quality;
  mat.defines = { ...(mat.defines ?? {}), DISP_STEPS: steps, DISP_SHADOW_STEPS: shadowSteps };
  mat.customProgramCacheKey = () => `disp-${steps}-${shadowSteps}`;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDispPos;\nvarying vec3 vDispNor;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n  vDispPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\n  vDispNor = normalize(mat3(modelMatrix) * normal);');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_DECL}`)
      .replace('#include <map_fragment>', FRAG_MAP);
  };
  mat.needsUpdate = true;
}

const FRAG_DECL = /* glsl */ `
varying vec3 vDispPos;
varying vec3 vDispNor;
uniform sampler2D uDispMap;
uniform float uDispDepth, uDispRelief, uDispScale, uDispTexel, uDispFar;
uniform vec3 uDispLight;
`;

// Replaces three's map_fragment. The tangent frame matches sink.ts worldUV():
// UVs are a box projection picked by the dominant normal axis.
const FRAG_MAP = /* glsl */ `
#ifdef USE_MAP
  vec3 dN = normalize(vDispNor);
  vec3 aN = abs(dN);
  vec3 dT, dB;
  if (aN.y >= aN.x && aN.y >= aN.z) { dT = vec3(1.0, 0.0, 0.0); dB = vec3(0.0, 0.0, 1.0); }
  else if (aN.x >= aN.z) { dT = vec3(0.0, 0.0, 1.0); dB = vec3(0.0, 1.0, 0.0); }
  else { dT = vec3(1.0, 0.0, 0.0); dB = vec3(0.0, 1.0, 0.0); }
  vec2 gx = dFdx(vMapUv), gy = dFdy(vMapUv);
  vec2 dUv = vMapUv;
  float dist = length(cameraPosition - vDispPos);
  #if DISP_STEPS > 0
  {
    vec3 V = normalize(cameraPosition - vDispPos);
    vec3 vTS = vec3(dot(V, dT), dot(V, dB), dot(V, dN));
    float fade = (1.0 - smoothstep(uDispFar * 0.6, uDispFar, dist)) * smoothstep(0.04, 0.15, vTS.z);
    // Total UV shift for a ray reaching the bottom of the height field.
    vec2 P = vTS.xy / max(vTS.z, 0.25) * uDispDepth * uDispScale * fade;
    float layer = 1.0 / float(DISP_STEPS);
    vec2 stepUv = P * layer;
    float cur = 1.0;
    vec2 uv = vMapUv;
    float h = textureGrad(uDispMap, uv, gx, gy).r;
    for (int i = 0; i < DISP_STEPS; i++) {
      if (h >= cur) break;
      cur -= layer;
      uv -= stepUv;
      h = textureGrad(uDispMap, uv, gx, gy).r;
    }
    // Linear refinement between the last two samples.
    vec2 prevUv = uv + stepUv;
    float after = h - cur;
    float before = textureGrad(uDispMap, prevUv, gx, gy).r - (cur + layer);
    float w = after / min(after - before, -1e-4);
    dUv = mix(uv, prevUv, clamp(w, 0.0, 1.0));
  }
  #endif
  float dH = textureGrad(uDispMap, dUv, gx, gy).r;
  vec4 sampledDiffuseColor = textureGrad(map, dUv, gx, gy);
  diffuseColor *= sampledDiffuseColor;

  // Relief shading: normal from the height gradient (metres per metre).
  vec2 ex = vec2(uDispTexel, 0.0);
  float hx = textureGrad(uDispMap, dUv + ex.xy, gx, gy).r - textureGrad(uDispMap, dUv - ex.xy, gx, gy).r;
  float hy = textureGrad(uDispMap, dUv + ex.yx, gx, gy).r - textureGrad(uDispMap, dUv - ex.yx, gx, gy).r;
  float slope = uDispDepth * uDispScale / (2.0 * uDispTexel);
  vec3 pN = normalize(dN - (dT * hx + dB * hy) * slope);
  vec3 L = normalize(uDispLight);
  float lit = clamp(1.0 + uDispRelief * 1.6 * (dot(pN, L) - dot(dN, L)), 0.45, 1.6);
  float cavity = mix(1.0 - 0.38 * uDispRelief, 1.0, smoothstep(0.05, 0.88, dH));
  float shadow = 1.0;
  #if DISP_SHADOW_STEPS > 0
  {
    vec3 lTS = vec3(dot(L, dT), dot(L, dB), dot(L, dN));
    if (lTS.z > 0.05 && dist < uDispFar) {
      vec2 Ps = lTS.xy / max(lTS.z, 0.3) * uDispDepth * uDispScale;
      float occ = 0.0;
      for (int i = 1; i <= DISP_SHADOW_STEPS; i++) {
        float t = float(i) / float(DISP_SHADOW_STEPS);
        float rayH = dH + (1.0 - dH) * t;
        float sh = textureGrad(uDispMap, dUv + Ps * (1.0 - dH) * t, gx, gy).r;
        occ = max(occ, (sh - rayH) * (1.0 - t) * 6.0);
      }
      shadow = 1.0 - 0.45 * clamp(occ, 0.0, 1.0) * (1.0 - smoothstep(uDispFar * 0.6, uDispFar, dist));
    }
  }
  #endif
  diffuseColor.rgb *= lit * cavity * shadow;
#endif
`;
