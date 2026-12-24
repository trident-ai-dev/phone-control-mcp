package dev.trident.adbsmart;

/** Maps an explicitly declared gesture coordinate space onto physical display pixels. */
final class GestureCoordinateMapper {
    private GestureCoordinateMapper() {}

    static float toPhysicalPixels(double value, float extent, String coordinateSpace,
                                  boolean normalizedAlias, boolean[] adapted) {
        String space = coordinateSpace == null ? "" : coordinateSpace;
        boolean normalizedThousand = "normalized_1000".equalsIgnoreCase(space);
        boolean normalized = normalizedAlias || normalizedThousand
                || "normalized".equalsIgnoreCase(space);
        if (!Double.isFinite(value)) return Float.NaN;

        if (normalized) {
            if (adapted != null && adapted.length > 0) adapted[0] = true;
            double fraction = normalizedThousand ? value / 1000.0 : value;
            return (float) (Math.max(0, Math.min(1, fraction)) * Math.max(0, extent - 1));
        }

        double clamped = Math.max(0, Math.min(Math.max(0, extent - 1), value));
        if (adapted != null && adapted.length > 0 && clamped != value) adapted[0] = true;
        return (float) clamped;
    }
}
