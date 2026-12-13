#include <node_api.h>
#include <png.h>
#include <jpeglib.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <setjmp.h>
#include <math.h>
#include <time.h>


struct jpeg_error_state {
  struct jpeg_error_mgr pub;
  jmp_buf jump;
};

struct jpeg_encode_state {
  struct jpeg_compress_struct cinfo;
  struct jpeg_error_state jerr;
  unsigned char *jpeg_data;
  unsigned long jpeg_size;
};

static void jpeg_fail(j_common_ptr cinfo) {
  struct jpeg_error_state *err = (struct jpeg_error_state *)cinfo->err;
  longjmp(err->jump, 1);
}

static double monotonic_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

static void secure_free(unsigned char *p, size_t n) {
  if (p) {
    static void *(*volatile zero_memory)(void *, int, size_t) = memset;
    zero_memory(p, 0, n);
    __asm__ __volatile__("" ::: "memory");
    free(p);
  }
}

static int get_integer_option(napi_env env, napi_value value, int32_t *out) {
  napi_valuetype type;
  double number = 0.0;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) return 0;
  if (napi_get_value_double(env, value, &number) != napi_ok
      || !isfinite(number) || floor(number) != number
      || number < -2147483648.0 || number > 2147483647.0) return 0;
  *out = (int32_t)number;
  return 1;
}

static int get_boolean_option(napi_env env, napi_value value, bool *out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_boolean) return 0;
  return napi_get_value_bool(env, value, out) == napi_ok;
}

static napi_value throw_error(napi_env env, const char *code, const char *message) {
  napi_throw_error(env, code, message);
  return NULL;
}

static napi_value png_to_jpeg(napi_env env, napi_callback_info info) {
  napi_value args[5];
  size_t argc = 5;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
    return throw_error(env, "EINVAL", "Expected PNG Buffer, maximum edge and JPEG quality");
  }

  bool is_buffer = false;
  if (napi_is_buffer(env, args[0], &is_buffer) != napi_ok || !is_buffer) {
    return throw_error(env, "EINVAL", "Screenshot must be a Node.js Buffer");
  }

  void *input_data = NULL;
  size_t input_length = 0;
  if (napi_get_buffer_info(env, args[0], &input_data, &input_length) != napi_ok
      || !input_data || input_length < 24 || input_length > 20u * 1024u * 1024u) {
    return throw_error(env, "EINVAL", "Invalid or empty PNG screenshot Buffer");
  }

  int32_t max_edge = 640, quality = 72, nearest = 0;
  bool profile = false;
  if (argc > 1 && !get_integer_option(env, args[1], &max_edge)) {
    return throw_error(env, "EINVAL", "Maximum image edge must be an integer number");
  }
  if (argc > 2 && !get_integer_option(env, args[2], &quality)) {
    return throw_error(env, "EINVAL", "JPEG quality must be an integer number");
  }
  if (argc > 3 && !get_integer_option(env, args[3], &nearest)) {
    return throw_error(env, "EINVAL", "Nearest-neighbour option must be an integer number");
  }
  if (argc > 4 && !get_boolean_option(env, args[4], &profile)) {
    return throw_error(env, "EINVAL", "Profile option must be a boolean");
  }
  double started_ms = monotonic_ms();
  if (max_edge < 128 || max_edge > 2048 || quality < 40 || quality > 95 || (nearest != 0 && nearest != 1)) {
    return throw_error(env, "EINVAL", "Image edge or JPEG quality is outside its safe range");
  }

  png_image image;
  memset(&image, 0, sizeof(image));
  image.version = PNG_IMAGE_VERSION;
  if (!png_image_begin_read_from_memory(&image, input_data, input_length)) {
    png_image_free(&image);
    return throw_error(env, "EPNG", "PNG header could not be decoded");
  }
  if (!image.width || !image.height
      || (uint64_t)image.width * (uint64_t)image.height > 16ULL * 1024ULL * 1024ULL) {
    png_image_free(&image);
    return throw_error(env, "EIMAGE_SIZE", "Screenshot dimensions exceed the safe decode limit");
  }

  image.format = PNG_FORMAT_RGBA;
  size_t source_size = PNG_IMAGE_SIZE(image);
  unsigned char *source = (unsigned char *)malloc(source_size);
  if (!source) {
    png_image_free(&image);
    return throw_error(env, "ENOMEM", "Not enough memory for screenshot decoding");
  }

  if (!png_image_finish_read(&image, NULL, source, 0, NULL)) {
    secure_free(source, source_size);
    png_image_free(&image);
    return throw_error(env, "EPNG", "PNG pixels could not be decoded");
  }

  double decoded_ms = monotonic_ms();
  unsigned int sw = image.width, sh = image.height;
  double scale = fmin(1.0, (double)max_edge / (double)(sw > sh ? sw : sh));
  unsigned int dw = (unsigned int)lround(sw * scale);
  unsigned int dh = (unsigned int)lround(sh * scale);
  if (!dw) dw = 1;
  if (!dh) dh = 1;
  size_t row_bytes = (size_t)dw * 3;
  unsigned char *row = (unsigned char *)malloc(row_bytes);
  if (!row) {
    secure_free(source, source_size);
    png_image_free(&image);
    return throw_error(env, "ENOMEM", "Not enough memory for resized screenshot row");
  }

  struct jpeg_encode_state *encoder = (struct jpeg_encode_state *)calloc(1, sizeof(*encoder));
  if (!encoder) {
    secure_free(source, source_size);
    secure_free(row, row_bytes);
    png_image_free(&image);
    return throw_error(env, "ENOMEM", "Not enough memory for JPEG encoder state");
  }
  encoder->cinfo.err = jpeg_std_error(&encoder->jerr.pub);
  encoder->jerr.pub.error_exit = jpeg_fail;

  if (setjmp(encoder->jerr.jump)) {
    if (encoder->cinfo.mem) jpeg_destroy_compress(&encoder->cinfo);
    if (encoder->jpeg_data) {
      volatile unsigned char *v = encoder->jpeg_data;
      for (unsigned long i = 0; i < encoder->jpeg_size; i++) v[i] = 0;
      free(encoder->jpeg_data);
    }
    secure_free(source, source_size);
    secure_free(row, row_bytes);
    png_image_free(&image);
    free(encoder);
    return throw_error(env, "EJPEG", "JPEG preview encoding failed");
  }

  jpeg_create_compress(&encoder->cinfo);
  jpeg_mem_dest(&encoder->cinfo, &encoder->jpeg_data, &encoder->jpeg_size);
  encoder->cinfo.image_width = dw;
  encoder->cinfo.image_height = dh;
  encoder->cinfo.input_components = 3;
  encoder->cinfo.in_color_space = JCS_RGB;
  jpeg_set_defaults(&encoder->cinfo);
  jpeg_set_quality(&encoder->cinfo, quality, TRUE);
  encoder->cinfo.dct_method = JDCT_FASTEST;
  encoder->cinfo.optimize_coding = FALSE;
  jpeg_start_compress(&encoder->cinfo, TRUE);

  while (encoder->cinfo.next_scanline < encoder->cinfo.image_height) {
    unsigned int y = encoder->cinfo.next_scanline;
    if (nearest) {
      unsigned int sy = (unsigned int)(((uint64_t)y * sh) / dh);
      if (sy >= sh) sy = sh - 1;
      const unsigned char *src_row = source + (size_t)sy * sw * 4;
      for (unsigned int x = 0; x < dw; x++) {
        unsigned int sx = (unsigned int)(((uint64_t)x * sw) / dw);
        if (sx >= sw) sx = sw - 1;
        row[(size_t)x * 3] = src_row[(size_t)sx * 4];
        row[(size_t)x * 3 + 1] = src_row[(size_t)sx * 4 + 1];
        row[(size_t)x * 3 + 2] = src_row[(size_t)sx * 4 + 2];
      }
    } else {
      double sy = ((double)y + 0.5) * (double)sh / (double)dh - 0.5;
      if (sy < 0) sy = 0;
      unsigned int y0 = (unsigned int)sy;
      unsigned int y1 = y0 + 1 < sh ? y0 + 1 : y0;
      double fy = sy - y0;
      for (unsigned int x = 0; x < dw; x++) {
        double sx = ((double)x + 0.5) * (double)sw / (double)dw - 0.5;
        if (sx < 0) sx = 0;
        unsigned int x0 = (unsigned int)sx;
        unsigned int x1 = x0 + 1 < sw ? x0 + 1 : x0;
        double fx = sx - x0;
        const unsigned char *p00 = source + ((size_t)y0 * sw + x0) * 4;
        const unsigned char *p10 = source + ((size_t)y0 * sw + x1) * 4;
        const unsigned char *p01 = source + ((size_t)y1 * sw + x0) * 4;
        const unsigned char *p11 = source + ((size_t)y1 * sw + x1) * 4;
        for (int c = 0; c < 3; c++) {
          double a = p00[c] + (p10[c] - p00[c]) * fx;
          double b = p01[c] + (p11[c] - p01[c]) * fx;
          row[(size_t)x * 3 + (size_t)c] = (unsigned char)(a + (b - a) * fy + 0.5);
        }
      }
    }
    JSAMPROW rows[1] = { row };
    jpeg_write_scanlines(&encoder->cinfo, rows, 1);
  }

  double resized_ms = monotonic_ms();
  jpeg_finish_compress(&encoder->cinfo);
  double encoded_ms = monotonic_ms();
  jpeg_destroy_compress(&encoder->cinfo);
  secure_free(source, source_size);
  secure_free(row, row_bytes);
  png_image_free(&image);

  napi_value jpeg_buffer;
  napi_status status = napi_create_buffer_copy(env, (size_t)encoder->jpeg_size, encoder->jpeg_data, NULL, &jpeg_buffer);
  if (encoder->jpeg_data) {
    static void *(*volatile zero_memory)(void *, int, size_t) = memset;
    zero_memory(encoder->jpeg_data, 0, (size_t)encoder->jpeg_size);
    __asm__ __volatile__("" ::: "memory");
    free(encoder->jpeg_data);
  }
  free(encoder);
  if (status != napi_ok) return throw_error(env, "ENOMEM", "Could not create the JPEG output Buffer");
  if (!profile) return jpeg_buffer;
  napi_value result, timing, value;
  napi_create_object(env, &result);
  napi_create_object(env, &timing);
  napi_set_named_property(env, result, "buffer", jpeg_buffer);
  napi_create_double(env, decoded_ms - started_ms, &value); napi_set_named_property(env, timing, "decodeAndAllocateMs", value);
  napi_create_double(env, resized_ms - decoded_ms, &value); napi_set_named_property(env, timing, "resizeMs", value);
  napi_create_double(env, encoded_ms - resized_ms, &value); napi_set_named_property(env, timing, "jpegEncodeMs", value);
  napi_create_double(env, monotonic_ms() - started_ms, &value); napi_set_named_property(env, timing, "totalMs", value);
  napi_set_named_property(env, result, "timing", timing);
  return result;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "pngToJpeg", NAPI_AUTO_LENGTH, png_to_jpeg, NULL, &fn) != napi_ok) return NULL;
  if (napi_set_named_property(env, exports, "pngToJpeg", fn) != napi_ok) return NULL;
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
