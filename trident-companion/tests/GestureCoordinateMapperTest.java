package dev.trident.adbsmart;

/** Standalone regression checks for the native gesture coordinate-space contract. */
public final class GestureCoordinateMapperTest {
    private GestureCoordinateMapperTest() {}

    private static void near(String label, double expected, double actual) {
        if (!Double.isFinite(actual) || Math.abs(expected - actual) > 0.001) {
            throw new AssertionError(label + ": expected " + expected + ", got " + actual);
        }
    }

    private static void check(String label, boolean expected, boolean actual) {
        if (expected != actual) throw new AssertionError(label + ": expected " + expected + ", got " + actual);
    }

    public static void main(String[] args) {
        boolean[] adapted = new boolean[]{false};
        near("normalized_1000 left edge", 0, GestureCoordinateMapper.toPhysicalPixels(0, 1080,
                "normalized_1000", false, adapted));
        check("normalized_1000 reports mapping", true, adapted[0]);

        adapted[0] = false;
        near("normalized_1000 center in portrait width", 539.5,
                GestureCoordinateMapper.toPhysicalPixels(500, 1080, "normalized_1000", false, adapted));
        near("normalized_1000 center in portrait height", 1199.5,
                GestureCoordinateMapper.toPhysicalPixels(500, 2400, "normalized_1000", false, adapted));
        near("normalized_1000 center in landscape width", 1199.5,
                GestureCoordinateMapper.toPhysicalPixels(500, 2400, "normalized_1000", false, adapted));
        near("normalized_1000 right edge", 1079,
                GestureCoordinateMapper.toPhysicalPixels(1000, 1080, "normalized_1000", false, adapted));

        near("existing normalized 0..1 center", 539.5,
                GestureCoordinateMapper.toPhysicalPixels(0.5, 1080, "normalized", false, adapted));
        near("existing pixel coordinates unchanged", 540,
                GestureCoordinateMapper.toPhysicalPixels(540, 1080, "physical_pixels", false, adapted));
        near("normalized aliases retain 0..1 semantics", 269.75,
                GestureCoordinateMapper.toPhysicalPixels(0.25, 1080, "", true, adapted));

        adapted[0] = false;
        near("normalized_1000 clamps above range", 1079,
                GestureCoordinateMapper.toPhysicalPixels(1200, 1080, "normalized_1000", false, adapted));
        check("normalized_1000 clamp reports mapping", true, adapted[0]);

        adapted[0] = false;
        near("physical pixels clamp to display", 1079,
                GestureCoordinateMapper.toPhysicalPixels(1200, 1080, "physical_pixels", false, adapted));
        check("physical pixel clamp reports adaptation", true, adapted[0]);

        if (!Float.isNaN(GestureCoordinateMapper.toPhysicalPixels(Double.NaN, 1080,
                "normalized_1000", false, adapted))) {
            throw new AssertionError("non-finite coordinate must remain invalid");
        }
        System.out.println("GestureCoordinateMapperTest: 14 coordinate assertions passed");
    }
}
