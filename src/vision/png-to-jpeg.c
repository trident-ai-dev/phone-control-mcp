#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <setjmp.h>
#include <math.h>
#include <png.h>
#include <jpeglib.h>

struct jpeg_error_state { struct jpeg_error_mgr pub; jmp_buf jump; };
struct jpeg_encode_state { struct jpeg_compress_struct cinfo; struct jpeg_error_state jerr; };
static void jpeg_fail(j_common_ptr cinfo) {
  struct jpeg_error_state *err = (struct jpeg_error_state *)cinfo->err;
  longjmp(err->jump, 1);
}

int main(int argc, char **argv) {
  int max_edge = argc > 1 ? atoi(argv[1]) : 768;
  int quality = argc > 2 ? atoi(argv[2]) : 78;
  if (max_edge < 128 || max_edge > 2048 || quality < 40 || quality > 95) return 2;

  png_image image;
  memset(&image, 0, sizeof(image));
  image.version = PNG_IMAGE_VERSION;
  if (!png_image_begin_read_from_stdio(&image, stdin)) return 3;
  if (!image.width || !image.height
      || (uint64_t)image.width * (uint64_t)image.height > 16ULL * 1024ULL * 1024ULL) {
    png_image_free(&image);
    return 9;
  }
  image.format = PNG_FORMAT_RGB;
  size_t src_size = PNG_IMAGE_SIZE(image);
  unsigned char *src = (unsigned char *)malloc(src_size);
  if (!src) { png_image_free(&image); return 4; }
  if (!png_image_finish_read(&image, NULL, src, 0, NULL)) {
    free(src); png_image_free(&image); return 5;
  }

  unsigned int sw = image.width, sh = image.height;
  double scale = fmin(1.0, (double)max_edge / (double)(sw > sh ? sw : sh));
  unsigned int dw = (unsigned int)lround(sw * scale);
  unsigned int dh = (unsigned int)lround(sh * scale);
  if (dw < 1) dw = 1;
  if (dh < 1) dh = 1;
  size_t row_bytes = (size_t)dw * 3;
  unsigned char *row = (unsigned char *)malloc(row_bytes);
  if (!row) { free(src); png_image_free(&image); return 6; }

  struct jpeg_encode_state *encoder = (struct jpeg_encode_state *)calloc(1, sizeof(*encoder));
  if (!encoder) {
    memset(src, 0, src_size); free(src);
    memset(row, 0, row_bytes); free(row);
    png_image_free(&image);
    return 10;
  }
  encoder->cinfo.err = jpeg_std_error(&encoder->jerr.pub);
  encoder->jerr.pub.error_exit = jpeg_fail;
  if (setjmp(encoder->jerr.jump)) {
    if (encoder->cinfo.mem) jpeg_destroy_compress(&encoder->cinfo);
    memset(src, 0, src_size); free(src);
    memset(row, 0, row_bytes); free(row);
    png_image_free(&image);
    free(encoder);
    return 7;
  }
  jpeg_create_compress(&encoder->cinfo);
  jpeg_stdio_dest(&encoder->cinfo, stdout);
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
      const unsigned char *p00 = src + ((size_t)y0 * sw + x0) * 3;
      const unsigned char *p10 = src + ((size_t)y0 * sw + x1) * 3;
      const unsigned char *p01 = src + ((size_t)y1 * sw + x0) * 3;
      const unsigned char *p11 = src + ((size_t)y1 * sw + x1) * 3;
      for (int c = 0; c < 3; c++) {
        double a = p00[c] + (p10[c] - p00[c]) * fx;
        double b = p01[c] + (p11[c] - p01[c]) * fx;
        row[(size_t)x * 3 + (size_t)c] = (unsigned char)(a + (b - a) * fy + 0.5);
      }
    }
    JSAMPROW rows[1] = { row };
    jpeg_write_scanlines(&encoder->cinfo, rows, 1);
  }

  jpeg_finish_compress(&encoder->cinfo);
  jpeg_destroy_compress(&encoder->cinfo);
  memset(src, 0, src_size); free(src);
  memset(row, 0, row_bytes); free(row);
  png_image_free(&image);
  free(encoder);
  fflush(stdout);
  return ferror(stdout) ? 8 : 0;
}
