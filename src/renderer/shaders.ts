export const VERTEX_SHADER_300 = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;

uniform vec4 u_tileRect;      // [x, y, w, h] in level-0 slide coordinates
uniform vec4 u_uvRect;        // [u0, v0, du, dv] sub-rect inside tile texture
uniform vec2 u_camCenter;     // [centerX, centerY] in level-0 slide coordinates
uniform float u_camZoom;      // CSS screen pixels per level-0 slide pixel
uniform float u_camRotation;  // clockwise screen rotation in radians
uniform vec2 u_viewportSize;  // [viewW, viewH] in CSS pixels

out vec2 v_uv;

void main() {
  vec2 world = u_tileRect.xy + a_pos * u_tileRect.zw;
  vec2 rel = (world - u_camCenter) * u_camZoom;
  float c = cos(u_camRotation);
  float s = sin(u_camRotation);
  vec2 screen = vec2(
    u_viewportSize.x * 0.5 + (rel.x * c - rel.y * s),
    u_viewportSize.y * 0.5 + (rel.x * s + rel.y * c)
  );
  vec2 ndc = vec2(
    (screen.x / max(u_viewportSize.x, 1.0)) * 2.0 - 1.0,
    1.0 - (screen.y / max(u_viewportSize.y, 1.0)) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_uv = u_uvRect.xy + a_pos * u_uvRect.zw;
}
`;

export const BRIGHTFIELD_FRAGMENT_300 = `#version 300 es
precision highp float;

in vec2 v_uv;

uniform sampler2D u_tex;
uniform float u_brightness; // -1..1, default 0
uniform float u_contrast;   // 0.1..3, default 1
uniform float u_gamma;      // 0.2..3, default 1
uniform float u_saturation; // 0..2, default 1

out vec4 fragColor;

void main() {
  vec4 texel = texture(u_tex, v_uv);
  vec3 rgb = (texel.rgb - 0.5) * u_contrast + 0.5 + u_brightness;
  rgb = clamp(rgb, 0.0, 1.0);
  float invGamma = 1.0 / max(u_gamma, 0.05);
  rgb = vec3(
    rgb.r > 0.0 ? pow(rgb.r, invGamma) : 0.0,
    rgb.g > 0.0 ? pow(rgb.g, invGamma) : 0.0,
    rgb.b > 0.0 ? pow(rgb.b, invGamma) : 0.0
  );
  float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb = mix(vec3(luma), rgb, u_saturation);
  rgb = clamp(rgb, 0.0, 1.0);
  fragColor = vec4(rgb, texel.a);
}
`;

export const FLUORESCENCE_UINT16_FRAGMENT_300 = `#version 300 es
precision highp float;
precision highp usampler2D;

in vec2 v_uv;

uniform usampler2D u_tex;
uniform vec2 u_texSize;
uniform float u_min;
uniform float u_max;
uniform float u_gamma;
uniform vec3 u_color;   // 0..1 RGB
uniform float u_opacity;

out vec4 fragColor;

void main() {
  vec2 coord = v_uv * u_texSize - 0.5;
  vec2 base = floor(coord);
  vec2 frac = coord - base;
  ivec2 maxIdx = ivec2(max(u_texSize - 1.0, vec2(0.0)));

  ivec2 p00 = clamp(ivec2(base), ivec2(0), maxIdx);
  ivec2 p10 = clamp(ivec2(base) + ivec2(1, 0), ivec2(0), maxIdx);
  ivec2 p01 = clamp(ivec2(base) + ivec2(0, 1), ivec2(0), maxIdx);
  ivec2 p11 = clamp(ivec2(base) + ivec2(1, 1), ivec2(0), maxIdx);

  float s00 = float(texelFetch(u_tex, p00, 0).r);
  float s10 = float(texelFetch(u_tex, p10, 0).r);
  float s01 = float(texelFetch(u_tex, p01, 0).r);
  float s11 = float(texelFetch(u_tex, p11, 0).r);

  float top = mix(s00, s10, frac.x);
  float bot = mix(s01, s11, frac.x);
  float val = mix(top, bot, frac.y);

  float norm = clamp((val - u_min) / max(u_max - u_min, 1e-5), 0.0, 1.0);
  float curved = norm > 0.0 ? pow(norm, 1.0 / max(u_gamma, 0.05)) : 0.0;
  float intensity = curved * clamp(u_opacity, 0.0, 1.0);
  fragColor = vec4(u_color * intensity, intensity);
}
`;

export const FLUORESCENCE_NORM_FRAGMENT_300 = `#version 300 es
precision highp float;

in vec2 v_uv;

uniform sampler2D u_tex;
uniform float u_min;
uniform float u_max;
uniform float u_gamma;
uniform vec3 u_color;   // 0..1 RGB
uniform float u_opacity;

out vec4 fragColor;

void main() {
  float val = texture(u_tex, v_uv).r;
  float norm = clamp((val - u_min) / max(u_max - u_min, 1e-5), 0.0, 1.0);
  float curved = norm > 0.0 ? pow(norm, 1.0 / max(u_gamma, 0.05)) : 0.0;
  float intensity = curved * clamp(u_opacity, 0.0, 1.0);
  fragColor = vec4(u_color * intensity, intensity);
}
`;
