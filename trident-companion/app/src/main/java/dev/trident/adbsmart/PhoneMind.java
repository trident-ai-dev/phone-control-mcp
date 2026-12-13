package dev.trident.adbsmart;

import android.content.Context;
import android.system.Os;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.io.FileWriter;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Random;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * PhoneMind is a small, randomly initialised neural action-policy hosted by Trident.
 * It is not a language model and never executes actions itself. It ranks only
 * Accessibility actions that Trident already validates.
 */
public final class PhoneMind {
    private static final int INPUT = 256;
    private static final int HIDDEN = 96;
    private static final int EXPERTS = 4;
    private static final int TOP_K = 2;
    private static final int MAX_NODES = 120;
    private static final int MAX_CANDIDATES = 48;
    private static final int MAX_TRANSITIONS_PER_TASK = 48;
    private static final int MAX_PENDING_TASKS = 32;
    private static final long MAX_PENDING_BYTES = 8L * 1024L * 1024L;
    private static final int MODEL_MAGIC = 0x504D4E44; // PMND
    private static final int MODEL_FORMAT = 1;
    private static final Pattern EMAIL = Pattern.compile("[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}", Pattern.CASE_INSENSITIVE);
    private static final Pattern PHONE = Pattern.compile("(?<!\\w)(?:\\+?\\d[\\d .()\\-]{7,}\\d)(?!\\w)");
    private static final Pattern LONG_DIGITS = Pattern.compile("\\b(?:\\d[ -]*?){12,19}\\b");
    private static final Pattern BEARER = Pattern.compile("(?i)Bearer\\s+[A-Za-z0-9._~+/-]+=*");
    private static final Pattern SECRET_FIELD = Pattern.compile("(?i)(password|passwd|passcode|pin|otp|one.?time|verification|security.?code|auth.?code|token|secret|credential|cvv|cvc|recovery.?phrase|private.?key|api.?key|access.?key|session.?cookie)");
    private static final Pattern SENSITIVE_PACKAGE = Pattern.compile("(?i)(?:^|\\.)(?:authenticator\\w*|password\\w*|credential\\w*|passkey\\w*|bitwarden|1password|lastpass|dashlane|keepass)(?:\\.|$)");
    private static final Pattern CURRENCY_AMOUNT = Pattern.compile("(?i)(?:₹|\\brs\\.?|\\binr\\b|\\busd\\b|[$€£])\\s*\\d[\\d,]*(?:\\.\\d{1,2})?");
    private static final Pattern CONTEXTUAL_ID = Pattern.compile("(?i)\\b(?:account|card|transaction|reference|ref|order|invoice|upi)\\s*(?:number|no\\.?|id|ending(?:\\s+in)?|is|[:=])?\\s*[A-Z0-9* -]*\\d[A-Z0-9* -]{2,20}");
    private static final Pattern VERIFICATION_VALUE = Pattern.compile("(?i)\\b(?:your\\s+)?(?:(?:one[- ]time|verification|security|login|confirmation|authentication|auth|otp)\\s+)?(?:code|passcode|token)\\s*(?:is\\s*)?[:=]?\\s*[A-Z0-9-]{4,16}\\b");
    private static final Pattern PAN_VALUE = Pattern.compile("(?i)\\b[A-Z]{5}\\d{4}[A-Z]\\b");
    private static final Pattern UPI_VALUE = Pattern.compile("(?i)\\b[A-Z0-9._-]{2,}@(ok[a-z]+|ybl|ibl|axl|upi)\\b");
    private static final Pattern SIX_DIGIT_CODE = Pattern.compile("\\b\\d{6}\\b");

    private static PhoneMind instance;
    private final File root;
    private final File pendingFile;
    private final File activeFile;
    private final File modelFile;
    private final File previousModelFile;
    private final File metadataFile;
    private Model model;
    private volatile JSONObject activeTask;
    private volatile String activeTaskId = "";
    private final float[] fastMemory = new float[INPUT];
    private String memoryTaskId = "";
    private long lastMemoryUpdateAt = 0;
    private String lastMemoryPackage = "";
    private volatile int modelVersion = 0;
    private volatile int trainedExamples = 0;
    private volatile int trainedTasks = 0;
    private volatile double validationAccuracy = 0;
    private volatile long lastTrainingAt = 0;
    private volatile String lastTrainingStatus = "Not trained yet";
    private volatile boolean autoTrainingEnabled = true;
    private final AtomicBoolean trainingInProgress = new AtomicBoolean(false);
    private volatile boolean trainingSnapshotReady = false;
    private volatile long trainingSnapshotBytes = 0;

    public static synchronized PhoneMind get(Context context) {
        if (instance == null) instance = new PhoneMind(context.getApplicationContext());
        return instance;
    }

    private PhoneMind(Context context) {
        this(context, new File(context.getNoBackupFilesDir(), "phonemind"));
    }

    private PhoneMind(Context context, File storageRoot) {
        root = storageRoot;
        pendingFile = new File(root, "pending-experiences.jsonl");
        activeFile = new File(root, "active-task.json");
        modelFile = new File(root, "phonemind.pmw");
        previousModelFile = new File(root, "phonemind.previous.pmw");
        metadataFile = new File(root, "metrics.json");
        if (!root.isDirectory() && !root.mkdirs()) {
            throw new IllegalStateException("Cannot create PhoneMind app-private storage");
        }
        if (!root.canWrite()) throw new IllegalStateException("PhoneMind storage is not writable");
        cleanupOrphanTemporaryFiles();
        loadMetadata();
        Model loaded = new Model();
        boolean checkpointLoaded = false;
        if (modelFile.isFile()) {
            try {
                loadModel(modelFile, loaded);
                checkpointLoaded = true;
                lastTrainingStatus = "Local checkpoint loaded";
            } catch (Exception primaryError) {
                lastTrainingStatus = "Primary checkpoint invalid; attempting previous checkpoint";
            }
        }
        if (!checkpointLoaded && previousModelFile.isFile()) {
            try {
                loaded = new Model();
                loadModel(previousModelFile, loaded);
                checkpointLoaded = true;
                try { restoreBackupCheckpoint(); } catch (Exception ignored) { }
                lastTrainingStatus = "Recovered previous validated checkpoint";
            } catch (Exception backupError) {
                lastTrainingStatus = "Both checkpoints invalid; starting a fresh model";
            }
        }
        if (checkpointLoaded) {
            model = loaded;
            modelVersion = loaded.version;
        } else {
            model = new Model();
            modelVersion = 0;
            trainedExamples = 0;
            trainedTasks = 0;
            validationAccuracy = 0;
            lastTrainingAt = 0;
        }
        if (activeFile.isFile()) {
            try {
                activeTask = new JSONObject(readAll(activeFile));
                activeTaskId = activeTask.optString("taskId", "");
            } catch (Exception ignored) {
                activeTask = null;
                activeTaskId = "";
            }
        }
    }

    public JSONObject status() throws Exception {
        int tasks = 0;
        int examples = 0;
        int trainableTasks = 0;
        int correctionCount = 0;
        if (pendingFile.isFile()) {
            try (BufferedReader reader = new BufferedReader(new FileReader(pendingFile))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (line.trim().isEmpty()) continue;
                    try {
                        JSONObject task = new JSONObject(line);
                        JSONArray transitions = task.optJSONArray("transitions");
                        if (transitions != null) {
                            tasks++;
                            examples += transitions.length();
                            for (int i = 0; i < transitions.length(); i++) {
                                JSONObject transition = transitions.optJSONObject(i);
                                if (transition != null && transition.optJSONObject("correction") != null) correctionCount++;
                            }
                            if (!examplesFrom(task).isEmpty()) trainableTasks++;
                        }
                    } catch (Exception ignored) { }
                }
            } catch (java.io.FileNotFoundException deletedDuringRead) {
                // A validated training promotion may remove the queue mid-read.
            }
        }
        long checkpointBytes = modelFile.isFile() ? modelFile.length() : 0;
        return new JSONObject()
                .put("ok", true)
                .put("name", "PhoneMind")
                .put("runtime", "native-trident-android")
                .put("architecture", "surprise-gated fast memory + sparse top-2 MoE policy")
                .put("languageModel", false)
                .put("pretrainedModelDownloaded", false)
                .put("modelInitialized", model != null)
                .put("trained", modelVersion > 0)
                .put("trainingInProgress", trainingInProgress.get())
                .put("trainingSnapshotReady", trainingSnapshotReady)
                .put("trainingSnapshotBytes", trainingSnapshotBytes)
                .put("modelVersion", modelVersion)
                .put("parameterCount", parameterCount())
                .put("modelBytes", checkpointBytes)
                .put("modelFile", modelFile.getName())
                .put("pendingTasks", tasks)
                .put("pendingTransitions", examples)
                .put("pendingTrainableTasks", trainableTasks)
                .put("pendingReviewTasks", Math.max(0, tasks - trainableTasks))
                .put("pendingCorrections", correctionCount)
                .put("pendingBytes", pendingFile.isFile() ? pendingFile.length() : 0)
                .put("pendingStorageLimitBytes", MAX_PENDING_BYTES)
                .put("activeTask", activeTaskId.isEmpty() ? JSONObject.NULL : activeTaskId)
                .put("trainedTasks", trainedTasks)
                .put("trainedExamples", trainedExamples)
                .put("validationMeanReciprocalRank", validationAccuracy)
                .put("lastTrainingAt", lastTrainingAt)
                .put("lastTrainingStatus", lastTrainingStatus)
                .put("autoTrainingEnabled", autoTrainingEnabled)
                .put("rawDataPolicy", "erase every consumed training batch after the attempt; retain only unconsumed tasks")
                .put("storageLocation", "Android no-backup app-private storage");
    }

    public synchronized JSONObject startTask(JSONObject request) throws Exception {
        String goal = redact(request == null ? "" : request.optString("goal", ""), 500);
        if (goal.trim().isEmpty()) throw new IllegalArgumentException("A non-empty task goal is required");
        if (activeTask != null || activeFile.isFile()) {
            // An unfinished task is never silently treated as a successful demonstration.
            if (!wipeAndDelete(activeFile)) {
                throw new java.io.IOException("Could not remove the previous unfinished PhoneMind task");
            }
            activeTask = null;
            activeTaskId = "";
        }
        activeTask = new JSONObject()
                .put("taskId", UUID.randomUUID().toString())
                .put("goal", goal)
                .put("startedAt", System.currentTimeMillis())
                .put("transitions", new JSONArray());
        activeTaskId = activeTask.optString("taskId");
        clearFastMemory();
        try {
            saveActiveTask();
        } catch (Exception error) {
            activeTask = null;
            activeTaskId = "";
            clearFastMemory();
            throw error;
        }
        return new JSONObject().put("ok", true)
                .put("learning", true)
                .put("taskId", activeTask.optString("taskId"))
                .put("goalStored", true)
                .put("storage", "Trident app-private");
    }

    public synchronized JSONObject recordTransition(JSONObject before, JSONObject action,
                                                     JSONObject after, boolean actionAccepted) throws Exception {
        if (activeTask == null) return new JSONObject().put("recorded", false).put("reason", "no_active_learning_task");
        JSONArray transitions = activeTask.optJSONArray("transitions");
        if (transitions == null) transitions = new JSONArray();
        if (transitions.length() >= MAX_TRANSITIONS_PER_TASK) {
            return new JSONObject().put("recorded", false).put("reason", "task_transition_limit");
        }
        JSONObject safeBefore = compactState(before);
        JSONObject safeAfter = compactState(after);
        if (isSensitiveState(safeBefore) || isSensitiveState(safeAfter)) {
            return new JSONObject().put("recorded", false).put("reason", "sensitive_ui_state_excluded");
        }
        JSONObject safeAction = compactAction(action);
        JSONObject transition = new JSONObject()
                .put("before", safeBefore)
                .put("action", safeAction)
                .put("after", safeAfter == null ? JSONObject.NULL : safeAfter)
                .put("actionAccepted", actionAccepted);
        JSONObject previousTask = new JSONObject(activeTask.toString());
        transitions.put(transition);
        activeTask.put("transitions", transitions);
        activeTask.put("updatedAt", System.currentTimeMillis());
        try {
            saveActiveTask();
        } catch (Exception error) {
            activeTask = previousTask;
            throw error;
        }
        updateFastMemory(activeTask.optString("goal"), safeAfter == null ? safeBefore : safeAfter);
        return new JSONObject().put("recorded", true).put("transitionCount", transitions.length());
    }

    public synchronized JSONObject finishTask(JSONObject request) throws Exception {
        if (activeTask == null) return new JSONObject().put("recorded", false).put("reason", "no_active_learning_task");
        String outcome = request == null ? "" : request.optString("outcome", "");
        if (!"success".equals(outcome) && !"failure".equals(outcome) && !"uncertain".equals(outcome)) {
            throw new IllegalArgumentException("outcome must be success, failure or uncertain");
        }
        JSONArray transitions = activeTask.optJSONArray("transitions");
        int count = transitions == null ? 0 : transitions.length();
        String taskId = activeTask.optString("taskId");
        String note = redact(request == null ? "" : request.optString("note", ""), 500);
        activeTask.put("outcome", outcome)
                .put("completedAt", System.currentTimeMillis())
                .put("outcomeNote", note);
        boolean added = false;
        String queueReason = "empty_task_not_retained";
        if (count > 0) {
            if (pendingContainsTask(taskId)) {
                queueReason = "task_already_queued";
            } else if (appendPending(activeTask)) {
                added = true;
                queueReason = "success".equals(outcome)
                        ? (examplesFrom(activeTask).isEmpty() ? "retained_for_review_no_supported_positive_actions" : "queued_for_local_training")
                        : "retained_for_explicit_user_correction";
            } else {
                queueReason = "pending_queue_storage_limit";
            }
        }
        boolean activeTaskFileDeleted = wipeAndDelete(activeFile);
        activeTask = null;
        activeTaskId = "";
        clearFastMemory();
        if (!activeTaskFileDeleted) {
            lastTrainingStatus = "Could not remove the completed active task file; cleanup needs retry";
            saveMetadata();
        }
        return new JSONObject().put("ok", true)
                .put("recorded", true)
                .put("taskId", taskId)
                .put("outcome", outcome)
                .put("transitions", count)
                .put("addedToTrainingQueue", added)
                .put("trainingQueueReason", queueReason)
                .put("activeTaskFileDeleted", activeTaskFileDeleted)
                .put("trainingPending", hasPendingTraining());
    }

    public synchronized JSONObject decide(String goal, JSONObject state) throws Exception {
        if (isSensitiveState(state)) {
            return new JSONObject().put("ok", true).put("learned", modelVersion > 0)
                    .put("actionRecommended", false)
                    .put("message", "PhoneMind abstained because this screen contains sensitive fields or app content; no state was stored.")
                    .put("candidateCount", 0).put("modelVersion", modelVersion);
        }
        if (modelVersion <= 0) {
            return new JSONObject().put("ok", true).put("learned", false)
                    .put("actionRecommended", false)
                    .put("message", "PhoneMind is initialised from random weights and is still collecting verified demonstrations.")
                    .put("modelVersion", modelVersion)
                    .put("candidateCount", makeCandidates(state).size());
        }
        List<Candidate> candidates = makeCandidates(state);
        if (candidates.isEmpty()) {
            return new JSONObject().put("ok", true).put("learned", true)
                    .put("actionRecommended", false).put("message", "No supported Accessibility action candidates were found.");
        }
        updateFastMemory(redact(goal, 500), compactState(state));
        float[] scores = new float[candidates.size()];
        for (int i = 0; i < candidates.size(); i++) {
            scores[i] = model.forward(buildFeatures(goal, state, candidates.get(i), fastMemory)).score;
        }
        int best = 0;
        int second = -1;
        for (int i = 1; i < scores.length; i++) {
            if (scores[i] > scores[best]) { second = best; best = i; }
            else if (second < 0 || scores[i] > scores[second]) second = i;
        }
        double[] probabilities = softmax(scores);
        double confidence = probabilities[best];
        double margin = second < 0 ? scores[best] : scores[best] - scores[second];
        Candidate selected = candidates.get(best);
        boolean confident = confidence >= 0.16 && margin >= 0.015f;
        JSONObject result = new JSONObject()
                .put("ok", true)
                .put("learned", true)
                .put("actionRecommended", confident)
                .put("modelVersion", modelVersion)
                .put("confidence", confidence)
                .put("scoreMargin", margin)
                .put("candidateCount", candidates.size())
                .put("action", confident ? selected.toJson() : JSONObject.NULL)
                .put("message", confident
                        ? "PhoneMind ranked this action from its locally learned policy. It has not executed it."
                        : "PhoneMind is uncertain; it abstained rather than guessing.");
        return result;
    }

    public JSONObject train() throws Exception {
        if (!trainingInProgress.compareAndSet(false, true)) {
            return new JSONObject().put("ok", true).put("trained", false)
                    .put("reason", "training_already_in_progress")
                    .put("trainingInProgress", true);
        }
        long snapshotBytes = 0;
        boolean optimizerStarted = false;
        boolean snapshotCleanupDone = false;
        try {
            List<JSONObject> tasks;
            Model candidate;
            int baseModelVersion;
            synchronized (this) {
                snapshotBytes = pendingFile.isFile() ? pendingFile.length() : 0;
                tasks = readPendingTasks();
                candidate = model.copy();
                baseModelVersion = modelVersion;
                trainingSnapshotBytes = snapshotBytes;
                trainingSnapshotReady = true;
            }

            List<Example> all = new ArrayList<>();
            List<List<Example>> grouped = new ArrayList<>();
            int correctionExamples = 0;
            for (JSONObject task : tasks) {
                List<Example> group = examplesFrom(task);
                if (!group.isEmpty()) {
                    grouped.add(group);
                    all.addAll(group);
                    for (Example example : group) if (example.corrected) correctionExamples++;
                }
            }
            if (grouped.size() < 3 || all.size() < 6) {
                synchronized (this) {
                    lastTrainingStatus = "Waiting for at least 6 verified actions across 3 successful or user-corrected task groups";
                    saveMetadata();
                }
                return new JSONObject().put("ok", true).put("trained", false)
                        .put("reason", "insufficient_verified_data")
                        .put("verifiedTaskGroups", grouped.size()).put("usableExamples", all.size())
                        .put("rawDataRetained", true)
                        .put("message", "No optimizer update was run; the unconsumed task data remains queued until a trainable batch is available.");
            }

            // Hold out multiple complete task groups once enough demonstrations exist.
            // This avoids letting a single two-transition task decide promotion.
            int validationGroupCount = grouped.size() >= 6 ? 2 : 1;
            int trainingGroupCount = grouped.size() - validationGroupCount;
            List<Example> validation = new ArrayList<>();
            List<Example> training = new ArrayList<>();
            for (int i = 0; i < grouped.size(); i++) {
                if (i >= trainingGroupCount) validation.addAll(grouped.get(i));
                else training.addAll(grouped.get(i));
            }
            if (training.size() < 4 || validation.size() < 2) {
                synchronized (this) {
                    lastTrainingStatus = "Waiting for enough distinct task groups for a stable held-out validation set";
                    saveMetadata();
                }
                return new JSONObject().put("ok", true).put("trained", false)
                        .put("reason", "insufficient_train_validation_split")
                        .put("trainingExamples", training.size()).put("validationExamples", validation.size())
                        .put("trainingTaskGroups", trainingGroupCount)
                        .put("validationTaskGroups", validationGroupCount)
                        .put("correctionExamples", correctionExamples)
                        .put("rawDataRetained", true);
            }

            double before = evaluate(candidate, validation);
            double beforeLoss = evaluateLoss(candidate, validation);
            if (!Double.isFinite(beforeLoss)) {
                synchronized (this) {
                    lastTrainingAt = System.currentTimeMillis();
                    lastTrainingStatus = "Training skipped because the held-out baseline was not finite";
                    saveMetadata();
                }
                return new JSONObject().put("ok", true).put("trained", false)
                        .put("reason", "invalid_validation_baseline")
                        .put("validationBefore", before).put("validationLossBefore", beforeLoss)
                        .put("rawDataRetained", true);
            }

            // Stable ordering makes the same captured batch reproducible.
            long shuffleSeed = 0x504D4E44L ^ ((long) baseModelVersion << 32) ^ tasks.size();
            for (JSONObject task : tasks) {
                shuffleSeed = shuffleSeed * 31L + task.optString("taskId", "").hashCode();
            }
            Random shuffle = new Random(shuffleSeed);
            Collections.shuffle(training, shuffle);

            // Train longer, but select the best validated epoch instead of blindly
            // promoting the final epoch. Keep the full candidate in memory only.
            final int epochs = 24;
            final float learningRate = 0.008f;
            final double allowedMrrDrop = Math.max(0.08, 0.55 / validation.size());
            Model bestCandidate = null;
            double bestLoss = beforeLoss;
            double bestMrr = before;
            int bestEpoch = 0;
            optimizerStarted = true;
            for (int epoch = 0; epoch < epochs; epoch++) {
                if (epoch > 0) Collections.shuffle(training, shuffle);
                for (Example example : training) {
                    trainExample(candidate, example, learningRate);
                }
                if (!candidate.hasFiniteWeights()) break;
                double epochMrr = evaluate(candidate, validation);
                double epochLoss = evaluateLoss(candidate, validation);
                if (Double.isFinite(epochLoss)
                        && epochMrr + allowedMrrDrop >= before
                        && epochLoss < bestLoss - 0.00002) {
                    bestCandidate = candidate.copy();
                    bestLoss = epochLoss;
                    bestMrr = epochMrr;
                    bestEpoch = epoch + 1;
                }
            }

            boolean promote = bestCandidate != null
                    && bestCandidate.hasFiniteWeights()
                    && Double.isFinite(bestLoss)
                    && bestLoss < beforeLoss - 0.0001
                    && bestMrr + allowedMrrDrop >= before;
            if (!promote) {
                synchronized (this) {
                    lastTrainingAt = System.currentTimeMillis();
                    boolean trainingBatchDataDeleted = removeTrainingSnapshot(snapshotBytes);
                    snapshotCleanupDone = trainingBatchDataDeleted;
                    long newerPendingBytes = pendingFile.isFile() ? pendingFile.length() : 0;
                    lastTrainingStatus = !trainingBatchDataDeleted
                            ? "Candidate rejected by held-out validation; cleanup of consumed task data needs retry"
                            : newerPendingBytes > 0
                                    ? "Candidate rejected by held-out validation; consumed task data erased; newer tasks remain queued"
                                    : "Candidate rejected by held-out validation; consumed task data erased";
                    saveMetadata();
                    return new JSONObject().put("ok", true).put("trained", false)
                            .put("reason", "validation_improvement_not_proven")
                            .put("validationBefore", before).put("validationAfter", bestMrr)
                            .put("validationLossBefore", beforeLoss).put("validationLossAfter", bestLoss)
                            .put("trainingExamples", training.size()).put("validationExamples", validation.size())
                            .put("trainingTaskGroups", trainingGroupCount)
                            .put("validationTaskGroups", validationGroupCount)
                            .put("epochsRun", epochs).put("bestEpoch", bestEpoch)
                            .put("allowedMrrDrop", allowedMrrDrop)
                            .put("correctionExamples", correctionExamples)
                            .put("trainingBatchDataDeleted", trainingBatchDataDeleted)
                            .put("rawTrainingDataDeleted", trainingBatchDataDeleted && newerPendingBytes == 0)
                            .put("newerPendingBytes", newerPendingBytes)
                            .put("rawDataRetained", !trainingBatchDataDeleted);
                }
            }

            candidate = bestCandidate;
            synchronized (this) {
                if (modelVersion != baseModelVersion) {
                    boolean trainingBatchDataDeleted = removeTrainingSnapshot(snapshotBytes);
                    snapshotCleanupDone = trainingBatchDataDeleted;
                    long newerPendingBytes = pendingFile.isFile() ? pendingFile.length() : 0;
                    lastTrainingStatus = trainingBatchDataDeleted
                            ? "Model version changed during training; candidate discarded and consumed task data erased"
                            : "Model version changed during training; candidate discarded but task-data cleanup needs retry";
                    saveMetadata();
                    return new JSONObject().put("ok", true).put("trained", false)
                            .put("reason", "model_version_changed")
                            .put("trainingBatchDataDeleted", trainingBatchDataDeleted)
                            .put("newerPendingBytes", newerPendingBytes)
                            .put("rawDataRetained", !trainingBatchDataDeleted);
                }
                candidate.version = baseModelVersion + 1;
                saveModel(candidate, modelFile, previousModelFile);
                model = candidate;
                modelVersion = candidate.version;
                trainedExamples += training.size();
                trainedTasks += trainingGroupCount;
                validationAccuracy = bestMrr;
                lastTrainingAt = System.currentTimeMillis();

                boolean trainingBatchDataDeleted = removeTrainingSnapshot(snapshotBytes);
                snapshotCleanupDone = trainingBatchDataDeleted;
                long newerPendingBytes = pendingFile.isFile() ? pendingFile.length() : 0;
                lastTrainingStatus = !trainingBatchDataDeleted
                        ? "Validated checkpoint promoted, but consumed task-data cleanup needs retry"
                        : newerPendingBytes > 0
                                ? "Validated checkpoint promoted; consumed task data erased; newer tasks remain queued"
                                : "Validated checkpoint promoted; consumed task data erased";
                saveMetadata();
                return new JSONObject().put("ok", true).put("trained", true)
                        .put("modelVersion", modelVersion)
                        .put("parameterCount", parameterCount())
                        .put("trainingExamples", training.size())
                        .put("validationExamples", validation.size())
                        .put("trainingTaskGroups", trainingGroupCount)
                        .put("validationTaskGroups", validationGroupCount)
                        .put("epochsRun", epochs).put("bestEpoch", bestEpoch)
                        .put("allowedMrrDrop", allowedMrrDrop)
                        .put("validationBefore", before)
                        .put("validationAfter", bestMrr)
                        .put("validationLossBefore", beforeLoss)
                        .put("validationLossAfter", bestLoss)
                        .put("correctionExamples", correctionExamples)
                        .put("trainingBatchDataDeleted", trainingBatchDataDeleted)
                        .put("rawTrainingDataDeleted", trainingBatchDataDeleted && newerPendingBytes == 0)
                        .put("newerPendingBytes", newerPendingBytes)
                        .put("checkpointBytes", modelFile.length())
                        .put("message", "Best held-out-validated epoch promoted. The consumed raw task batch was erased; only model weights and aggregate metrics remain.");
            }
        } finally {
            // If training was interrupted after the optimizer consumed the snapshot,
            // still erase that batch. Tasks appended after the snapshot are preserved.
            if (optimizerStarted && !snapshotCleanupDone && snapshotBytes > 0) {
                synchronized (this) {
                    try {
                        snapshotCleanupDone = removeTrainingSnapshot(snapshotBytes);
                        long remaining = pendingFile.isFile() ? pendingFile.length() : 0;
                        lastTrainingStatus = snapshotCleanupDone
                                ? (remaining > 0
                                        ? "Training attempt ended; consumed task data erased; newer tasks remain queued"
                                        : "Training attempt ended; consumed task data erased")
                                : "Training attempt ended, but consumed task-data cleanup failed";
                        saveMetadata();
                    } catch (Exception cleanupError) {
                        lastTrainingStatus = "Training attempt ended, but consumed task-data cleanup failed: "
                                + cleanupError.getClass().getSimpleName();
                        try { saveMetadata(); } catch (Exception ignored) { }
                    }
                }
            }
            trainingSnapshotReady = false;
            trainingSnapshotBytes = 0;
            trainingInProgress.set(false);
        }
    }

    private boolean removeTrainingSnapshot(long snapshotBytes) throws Exception {
        if (snapshotBytes <= 0) return true;
        if (!pendingFile.isFile()) return true;
        long currentLength = pendingFile.length();
        if (currentLength < snapshotBytes) return false;
        if (currentLength == snapshotBytes) return wipeAndDelete(pendingFile);

        File remainder = new File(root, "pending-experiences.remaining.tmp");
        try {
            try (RandomAccessFile input = new RandomAccessFile(pendingFile, "r");
                 FileOutputStream output = new FileOutputStream(remainder)) {
                input.seek(snapshotBytes);
                byte[] buffer = new byte[8192];
                int count;
                while ((count = input.read(buffer)) >= 0) output.write(buffer, 0, count);
                output.flush();
                output.getFD().sync();
            }
            Os.rename(remainder.getAbsolutePath(), pendingFile.getAbsolutePath());
            return true;
        } finally {
            if (remainder.exists()) wipeAndDelete(remainder);
        }
    }

    public synchronized JSONObject deepSelfTest(Context context) throws Exception {
        File diagnosticRoot = new File(root, "diagnostic-" + UUID.randomUUID());
        if (!diagnosticRoot.mkdirs()) throw new java.io.IOException("Cannot create isolated PhoneMind diagnostic directory");
        JSONObject result = new JSONObject();
        boolean trained = false;
        boolean checkpointRestored = false;
        boolean metricsRestored = false;
        boolean trainingSnapshotDeleted = false;
        boolean newerTaskPreserved = false;
        boolean credentialTextPreserved = false;
        boolean personalAppStateIncluded = false;
        boolean correctionReviewPassed = false;
        boolean tempDirectoryDeleted = false;
        try {
            PhoneMind diagnostic = new PhoneMind(context, diagnosticRoot);
            JSONArray nodes = new JSONArray();
            for (int i = 0; i < 10; i++) {
                nodes.put(new JSONObject()
                        .put("path", new JSONArray().put(i))
                        .put("className", "android.widget.Button")
                        .put("resourceId", "diagnostic_button_" + i)
                        .put("text", "Diagnostic choice " + i)
                        .put("clickable", true)
                        .put("enabled", true)
                        .put("visible", true)
                        .put("packageName", "phonemind.diagnostic"));
            }
            JSONObject state = new JSONObject()
                    .put("packageName", "phonemind.diagnostic")
                    .put("source", "synthetic")
                    .put("nodes", nodes);
            List<Candidate> candidates = diagnostic.makeCandidates(state);
            int targetIndex = 0;
            float worstScore = Float.POSITIVE_INFINITY;
            for (int i = 0; i < candidates.size(); i++) {
                float score = diagnostic.model.forward(buildFeatures(
                        "diagnostic choose the correct control", state, candidates.get(i), null)).score;
                if (!Float.isFinite(score)) throw new IllegalStateException("Initial synthetic score was not finite");
                if (score < worstScore) {
                    worstScore = score;
                    targetIndex = i;
                }
            }
            Candidate target = candidates.get(targetIndex);
            JSONObject action = new JSONObject().put("action", target.action);
            if (target.path != null) action.put("path", new JSONArray(target.path.toString()));

            JSONObject notificationNode = new JSONObject()
                    .put("path", new JSONArray().put(0))
                    .put("className", "android.widget.TextView")
                    .put("resourceId", "notification_content")
                    .put("text", "Private conversation text must never enter PhoneMind")
                    .put("packageName", "com.whatsapp")
                    .put("clickable", true)
                    .put("enabled", true)
                    .put("visible", true);
            JSONObject notificationShade = new JSONObject()
                    .put("packageName", "com.android.systemui")
                    .put("nodes", new JSONArray().put(notificationNode));
            personalAppStateIncluded = !isSensitiveState(compactState(notificationShade));

            diagnostic.startTask(new JSONObject().put("goal", "local personal-content learning check"));
            JSONObject reviewAction = new JSONObject().put("action", "click").put("path", new JSONArray().put(0));
            JSONObject included = diagnostic.recordTransition(notificationShade, reviewAction, state, true);
            personalAppStateIncluded = personalAppStateIncluded && included.optBoolean("recorded");
            JSONObject uncertainFeedback = diagnostic.finishTask(new JSONObject().put("outcome", "uncertain"));
            boolean uncertainWasNotPositive = !diagnostic.hasPendingTraining();
            JSONObject reviewBeforeCorrection = diagnostic.reviewTasks();
            Candidate correctedCandidate = new Candidate("back", null, "Android back");
            JSONObject corrected = diagnostic.correctTask(new JSONObject()
                    .put("taskId", uncertainFeedback.optString("taskId"))
                    .put("transitionIndex", 0)
                    .put("correctedAction", correctedCandidate.toJson())
                    .put("reason", "Synthetic self-test correction"));
            List<JSONObject> correctionTasks = diagnostic.readPendingTasks();
            List<Example> correctionExamples = correctionTasks.isEmpty()
                    ? new ArrayList<>() : diagnostic.examplesFrom(correctionTasks.get(0));
            correctionReviewPassed = uncertainWasNotPositive
                    && reviewBeforeCorrection.optInt("returnedTasks") == 1
                    && corrected.optBoolean("recorded")
                    && corrected.optBoolean("trainingEligible")
                    && correctionExamples.size() == 1
                    && correctionExamples.get(0).corrected
                    && diagnostic.hasPendingTraining();

            for (int taskIndex = 0; taskIndex < 2; taskIndex++) {
                diagnostic.startTask(new JSONObject().put("goal", "diagnostic choose the correct control"));
                for (int step = 0; step < 8; step++) {
                    JSONObject captured = diagnostic.recordTransition(state, action, state, true);
                    if (!captured.optBoolean("recorded")) {
                        throw new IllegalStateException("Synthetic transition was not recorded: " + captured.optString("reason"));
                    }
                }
                JSONObject feedback = diagnostic.finishTask(new JSONObject().put("outcome", "success"));
                if (!feedback.optBoolean("addedToTrainingQueue")) {
                    throw new IllegalStateException("Synthetic successful task was not queued: " + feedback.optString("trainingQueueReason"));
                }
            }

            AtomicReference<JSONObject> trainingResult = new AtomicReference<>();
            AtomicReference<Exception> trainingFailure = new AtomicReference<>();
            Thread trainer = new Thread(() -> {
                try { trainingResult.set(diagnostic.train()); }
                catch (Exception error) { trainingFailure.set(error); }
            }, "phonemind-deep-selftest-trainer");
            trainer.start();

            long snapshotDeadline = System.currentTimeMillis() + 5000;
            while (!diagnostic.trainingSnapshotReady && trainer.isAlive()
                    && System.currentTimeMillis() < snapshotDeadline) {
                Thread.sleep(2);
            }
            if (!diagnostic.trainingSnapshotReady) {
                trainer.join(30000);
                if (trainingFailure.get() != null) throw trainingFailure.get();
                throw new IllegalStateException("Training snapshot did not become ready");
            }

            // Add a fresh task after the training snapshot. It must survive promotion of the older batch.
            diagnostic.startTask(new JSONObject().put("goal", "new task arriving during PhoneMind training"));
            JSONObject newTransition = diagnostic.recordTransition(state, action, state, true);
            if (!newTransition.optBoolean("recorded")) {
                throw new IllegalStateException("New task could not be recorded during training");
            }
            JSONObject newFeedback = diagnostic.finishTask(new JSONObject().put("outcome", "success"));
            if (!newFeedback.optBoolean("addedToTrainingQueue")) {
                throw new IllegalStateException("Newer task was not queued during training");
            }

            trainer.join(30000);
            if (trainer.isAlive()) throw new IllegalStateException("PhoneMind deep diagnostic training did not finish within 30 seconds");
            if (trainingFailure.get() != null) throw trainingFailure.get();
            JSONObject training = trainingResult.get();
            if (training == null) throw new IllegalStateException("PhoneMind training returned no result");
            trained = training.optBoolean("trained");
            result.put("training", training);
            JSONObject afterTraining = diagnostic.status();
            trainingSnapshotDeleted = training.optBoolean("trainingBatchDataDeleted", false);
            newerTaskPreserved = afterTraining.optInt("pendingTasks") == 1
                    && afterTraining.optInt("pendingTransitions") == 1
                    && afterTraining.optLong("pendingBytes") > 0;

            String preserved = redact("Balance ₹12,345.67; email person@example.com; account 12345678; PIN is 1234; OTP code is 123456; Authentication code is 918273; Backup code is Q7P4-19XZ; password hunter2; recovery phrase is alpha beta gamma; Bearer abc.def", 500);
            credentialTextPreserved = preserved.contains("PIN is 1234")
                    && preserved.contains("OTP code is 123456")
                    && preserved.contains("Authentication code is 918273")
                    && preserved.contains("Backup code is Q7P4-19XZ")
                    && preserved.contains("password hunter2")
                    && preserved.contains("recovery phrase is alpha beta gamma")
                    && preserved.contains("Bearer abc.def");

            if (trained && diagnostic.modelFile.isFile()) {
                copyFile(diagnostic.modelFile, diagnostic.previousModelFile);
                try (FileOutputStream corrupt = new FileOutputStream(diagnostic.modelFile)) {
                    corrupt.write(new byte[]{0, 1, 2, 3, 4, 5});
                    corrupt.getFD().sync();
                }
                PhoneMind recovered = new PhoneMind(context, diagnosticRoot);
                JSONObject recoveredStatus = recovered.status();
                checkpointRestored = recoveredStatus.optBoolean("trained")
                        && recoveredStatus.optInt("modelVersion") == training.optInt("modelVersion")
                        && recovered.modelFile.length() == (16L + (long) parameterCount() * 4L);
                metricsRestored = Math.abs(recoveredStatus.optDouble("validationMeanReciprocalRank", -1)
                        - training.optDouble("validationAfter", -2)) < 0.000001;
                result.put("recoveredModelVersion", recoveredStatus.optInt("modelVersion"));
                result.put("recoveredValidationMeanReciprocalRank",
                        recoveredStatus.optDouble("validationMeanReciprocalRank", -1));
            }

            result.put("trainedCheckpoint", trained)
                    .put("trainingSnapshotDeleted", trainingSnapshotDeleted)
                    .put("newerTaskPreservedDuringTraining", newerTaskPreserved)
                    .put("credentialTextPreserved", credentialTextPreserved)
                    .put("personalNotificationAppContentIncluded", personalAppStateIncluded)
                    .put("correctionReviewAndPairwiseExample", correctionReviewPassed)
                    .put("checkpointBackupRecovery", checkpointRestored)
                    .put("metricsRoundTrip", metricsRestored)
                    .put("trainingExamples", training.optInt("trainingExamples"))
                    .put("validationExamples", training.optInt("validationExamples"))
                    .put("parameterCount", parameterCount())
                    .put("diagnosticDataStoredInProduction", false);
        } finally {
            tempDirectoryDeleted = deleteDiagnosticTree(diagnosticRoot);
        }
        result.put("temporaryDiagnosticDirectoryDeleted", tempDirectoryDeleted);
        result.put("passed", trained && checkpointRestored && metricsRestored
                && trainingSnapshotDeleted && newerTaskPreserved && credentialTextPreserved
                && personalAppStateIncluded && correctionReviewPassed && tempDirectoryDeleted);
        return result;
    }

    private static boolean deleteDiagnosticTree(File file) {
        if (file == null || !file.exists()) return true;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children == null) return false;
            for (File child : children) if (!deleteDiagnosticTree(child)) return false;
        }
        try { file.delete(); } catch (Exception ignored) { }
        return !file.exists();
    }

    public synchronized JSONObject selfTest() throws Exception {
        // Synthetic, in-memory only test: nothing from the phone and no files are touched.
        JSONArray nodes = new JSONArray();
        for (int i = 0; i < 10; i++) {
            nodes.put(new JSONObject()
                    .put("path", new JSONArray().put(i))
                    .put("className", "android.widget.Button")
                    .put("resourceId", "diagnostic_button_" + i)
                    .put("text", "Diagnostic choice " + i)
                    .put("clickable", true)
                    .put("enabled", true)
                    .put("visible", true));
        }
        JSONObject state = new JSONObject().put("packageName", "phoneMind.selfTest").put("nodes", nodes);
        List<Candidate> candidates = makeCandidates(state);
        Model probe = new Model();
        int targetIndex = 0;
        float worstScore = Float.POSITIVE_INFINITY;
        for (int i = 0; i < candidates.size(); i++) {
            float score = probe.forward(buildFeatures("diagnostic choose the correct control",
                    state, candidates.get(i), null)).score;
            if (score < worstScore) {
                worstScore = score;
                targetIndex = i;
            }
        }
        Example example = new Example("diagnostic choose the correct control", state, candidates, targetIndex, new float[INPUT]);
        List<Example> validation = Arrays.asList(example, example, example, example);
        double before = evaluate(probe, validation);
        long inferenceStarted = System.nanoTime();
        int inferenceRuns = 20;
        for (int run = 0; run < inferenceRuns; run++) {
            for (Candidate candidate : candidates) {
                probe.forward(buildFeatures("diagnostic choose the correct control", state, candidate, null));
            }
        }
        long inferencePerDecision = (System.nanoTime() - inferenceStarted) / 1000000L / inferenceRuns;
        long started = System.nanoTime();
        for (int epoch = 0; epoch < 80; epoch++) trainExample(probe, example, 0.006f);
        double after = evaluate(probe, validation);
        long elapsed = (System.nanoTime() - started) / 1000000L;
        return new JSONObject().put("ok", true)
                .put("passed", after > before + 0.05)
                .put("parameterCount", parameterCount())
                .put("experts", EXPERTS)
                .put("activeExpertsPerCandidate", TOP_K)
                .put("syntheticCandidateCount", candidates.size())
                .put("syntheticExamples", validation.size())
                .put("meanReciprocalRankBefore", before)
                .put("meanReciprocalRankAfter", after)
                .put("trainingMilliseconds", elapsed)
                .put("inferenceMillisecondsPerDecision", inferencePerDecision)
                .put("persistedAnyData", false)
                .put("modifiedProductionWeights", false)
                .put("note", "The diagnostic selected the initially lowest-ranked synthetic action as its target.");
    }

    public synchronized boolean hasPendingTraining() {
        if (!pendingFile.isFile() || pendingFile.length() == 0) return false;
        try {
            for (JSONObject task : readPendingTasks()) {
                if (!examplesFrom(task).isEmpty()) return true;
            }
        } catch (Exception ignored) { }
        return false;
    }

    /** Lists a bounded set of finished episodes awaiting review. */
    public synchronized JSONObject reviewTasks() throws Exception {
        List<JSONObject> tasks = readPendingTasks();
        JSONArray review = new JSONArray();
        int from = Math.max(0, tasks.size() - 6);
        for (int taskIndex = from; taskIndex < tasks.size(); taskIndex++) {
            JSONObject task = tasks.get(taskIndex);
            JSONArray source = task.optJSONArray("transitions");
            JSONArray items = new JSONArray();
            int firstTransition = Math.max(0, (source == null ? 0 : source.length()) - 16);
            if (source != null) {
                for (int i = firstTransition; i < source.length(); i++) {
                    JSONObject transition = source.optJSONObject(i);
                    if (transition == null) continue;
                    JSONObject state = transition.optJSONObject("before");
                    JSONObject action = transition.optJSONObject("action");
                    List<Candidate> candidates = makeCandidates(state);
                    JSONArray options = new JSONArray();
                    for (int c = 0; c < candidates.size() && c < 18; c++) options.put(candidates.get(c).toJson());
                    int originalCandidate = findTarget(candidates, action);
                    if (originalCandidate >= 18 && originalCandidate < candidates.size()) {
                        options.put(candidates.get(originalCandidate).toJson());
                    }
                    JSONObject item = new JSONObject()
                            .put("transitionIndex", i)
                            .put("action", action == null ? JSONObject.NULL : new JSONObject(action.toString()))
                            .put("label", actionLabel(state, action))
                            .put("actionAccepted", transition.optBoolean("actionAccepted", false))
                            .put("corrected", transition.optJSONObject("correction") != null)
                            .put("candidateCount", candidates.size())
                            .put("candidatesTruncated", candidates.size() > options.length())
                            .put("candidates", options);
                    JSONObject correction = transition.optJSONObject("correction");
                    if (correction != null) item.put("correction", new JSONObject(correction.toString()));
                    items.put(item);
                }
            }
            review.put(new JSONObject()
                    .put("taskId", task.optString("taskId", ""))
                    .put("goal", redact(task.optString("goal", ""), 240))
                    .put("outcome", task.optString("outcome", "unknown"))
                    .put("completedAt", task.optLong("completedAt", 0))
                    .put("transitionCount", source == null ? 0 : source.length())
                    .put("correctionCount", countCorrections(source))
                    .put("transitions", items));
        }
        return new JSONObject().put("ok", true)
                .put("reviewTasks", review)
                .put("returnedTasks", review.length())
                .put("maxTasks", 6)
                .put("note", "Use taskId and zero-based transitionIndex with phone_learning_correct. Candidate paths are review-time labels only.");
    }

    /** Stores an explicit human preference over the action originally attempted. */
    public synchronized JSONObject correctTask(JSONObject request) throws Exception {
        if (trainingInProgress.get() || trainingSnapshotReady) {
            throw new IllegalStateException("A training snapshot is active; retry the correction after that batch finishes");
        }
        String taskId = request == null ? "" : request.optString("taskId", "").trim();
        int transitionIndex = request == null ? -1 : request.optInt("transitionIndex", -1);
        JSONObject requestedAction = request == null ? null : request.optJSONObject("correctedAction");
        String reason = redact(request == null ? "" : request.optString("reason", ""), 400);
        if (taskId.isEmpty() || taskId.length() > 80) throw new IllegalArgumentException("A valid taskId is required");
        if (transitionIndex < 0 || transitionIndex >= MAX_TRANSITIONS_PER_TASK) throw new IllegalArgumentException("transitionIndex must be a zero-based task transition index");
        if (requestedAction == null) throw new IllegalArgumentException("correctedAction is required");

        List<JSONObject> tasks = readPendingTasks();
        boolean foundTask = false;
        JSONObject response = null;
        StringBuilder serialized = new StringBuilder();
        int totalCorrections = 0;
        for (JSONObject task : tasks) {
            if (taskId.equals(task.optString("taskId", ""))) {
                foundTask = true;
                JSONArray transitions = task.optJSONArray("transitions");
                if (transitions == null || transitionIndex >= transitions.length()) {
                    throw new IllegalArgumentException("The requested transitionIndex does not exist in this task");
                }
                JSONObject transition = transitions.optJSONObject(transitionIndex);
                JSONObject state = transition == null ? null : transition.optJSONObject("before");
                JSONObject originalAction = transition == null ? null : transition.optJSONObject("action");
                if (state == null || originalAction == null) throw new IllegalArgumentException("The selected transition has no usable Accessibility state/action");
                List<Candidate> candidates = makeCandidates(state);
                int preferredIndex = findTarget(candidates, requestedAction);
                if (preferredIndex < 0) throw new IllegalArgumentException("correctedAction must exactly match one of the recorded supported candidates");
                int originalIndex = findTarget(candidates, originalAction);
                if (preferredIndex == originalIndex) throw new IllegalArgumentException("The correction must select a different action from the originally attempted action");
                Candidate preferred = candidates.get(preferredIndex);
                JSONObject correction = new JSONObject()
                        .put("preferredAction", preferred.toJson())
                        .put("rejectedAction", new JSONObject(originalAction.toString()))
                        .put("source", "explicit_user_correction")
                        .put("reason", reason)
                        .put("correctedAt", System.currentTimeMillis());
                transition.put("correction", correction);
                totalCorrections = countCorrections(transitions);
                response = new JSONObject()
                        .put("ok", true)
                        .put("recorded", true)
                        .put("taskId", taskId)
                        .put("transitionIndex", transitionIndex)
                        .put("preferredAction", preferred.toJson())
                        .put("rejectedAction", new JSONObject(originalAction.toString()))
                        .put("correctionCount", totalCorrections)
                        .put("taskOutcome", task.optString("outcome", "unknown"))
                        .put("trainingEligible", !examplesFrom(task).isEmpty())
                        .put("message", "Correction saved locally as a positive preference; the original action remains a competing negative candidate.");
            }
            serialized.append(task.toString()).append('\n');
        }
        if (!foundTask) throw new IllegalArgumentException("taskId was not found in the retained PhoneMind review queue");
        if (trainingInProgress.get() || trainingSnapshotReady) throw new IllegalStateException("Training began before the correction could be saved; retry after it finishes");
        writeAtomically(pendingFile, serialized.toString());
        lastTrainingStatus = "Explicit user correction recorded; eligible for future local training";
        saveMetadata();
        response.put("pendingTasks", tasks.size()).put("pendingCorrections", totalCorrections);
        return response;
    }

    private static int countCorrections(JSONArray transitions) {
        int count = 0;
        if (transitions == null) return count;
        for (int i = 0; i < transitions.length(); i++) {
            JSONObject transition = transitions.optJSONObject(i);
            if (transition != null && transition.optJSONObject("correction") != null) count++;
        }
        return count;
    }

    private static String actionLabel(JSONObject state, JSONObject action) {
        if (action == null) return "";
        JSONArray path = action.optJSONArray("path");
        JSONArray nodes = state == null ? null : state.optJSONArray("nodes");
        if (path != null && nodes != null) {
            for (int i = 0; i < nodes.length(); i++) {
                JSONObject node = nodes.optJSONObject(i);
                if (node != null && samePath(node.optJSONArray("path"), path)) {
                    String label = redact(node.optString("text", ""), 120);
                    if (label.isEmpty()) label = redact(node.optString("contentDescription", ""), 120);
                    if (label.isEmpty()) label = descendantLabel(nodes, path, i);
                    if (!label.isEmpty()) return label;
                }
            }
        }
        return action.optString("action", "");
    }

    private static String descendantLabel(JSONArray nodes, JSONArray parentPath, int parentIndex) {
        if (nodes == null || parentPath == null) return "";
        String best = "";
        int bestDepth = Integer.MAX_VALUE;
        for (int i = 0; i < nodes.length(); i++) {
            if (i == parentIndex) continue;
            JSONObject child = nodes.optJSONObject(i);
            JSONArray childPath = child == null ? null : child.optJSONArray("path");
            if (childPath == null || childPath.length() <= parentPath.length()
                    || childPath.length() >= bestDepth) continue;
            boolean descendant = true;
            for (int p = 0; p < parentPath.length(); p++) {
                if (childPath.optInt(p, -1) != parentPath.optInt(p, -2)) {
                    descendant = false;
                    break;
                }
            }
            if (!descendant) continue;
            String label = redact(child.optString("text", ""), 90);
            if (label.isEmpty()) label = redact(child.optString("contentDescription", ""), 90);
            if (!label.isEmpty()) {
                best = label;
                bestDepth = childPath.length();
            }
        }
        return best;
    }

    public boolean isLearningActive() {
        return activeTask != null;
    }

    public boolean isAutoTrainingEnabled() { return autoTrainingEnabled; }

    public boolean isTrainingInProgress() { return trainingInProgress.get(); }

    public synchronized void setAutoTrainingEnabled(boolean enabled) throws Exception {
        boolean previous = autoTrainingEnabled;
        autoTrainingEnabled = enabled;
        try {
            saveMetadata();
        } catch (Exception error) {
            autoTrainingEnabled = previous;
            throw error;
        }
    }

    private boolean pendingContainsTask(String taskId) throws Exception {
        if (!pendingFile.isFile()) return false;
        try (BufferedReader reader = new BufferedReader(new FileReader(pendingFile))) {
            String line;
            while ((line = reader.readLine()) != null) {
                try {
                    if (taskId.equals(new JSONObject(line).optString("taskId"))) return true;
                } catch (Exception ignored) { }
            }
        }
        return false;
    }

    private boolean appendPending(JSONObject task) throws Exception {
        int queuedTasks = 0;
        if (pendingFile.isFile()) {
            try (BufferedReader reader = new BufferedReader(new FileReader(pendingFile))) {
                while (reader.readLine() != null) queuedTasks++;
            }
        }
        byte[] encoded = task.toString().getBytes(StandardCharsets.UTF_8);
        long projectedSize = (pendingFile.isFile() ? pendingFile.length() : 0) + encoded.length + 1;
        if (queuedTasks >= MAX_PENDING_TASKS || projectedSize > MAX_PENDING_BYTES) {
            lastTrainingStatus = "Pending training queue reached its 8 MB / 32-task storage limit";
            saveMetadata();
            return false;
        }
        try (FileOutputStream stream = new FileOutputStream(pendingFile, true)) {
            stream.write(encoded);
            stream.write('\n');
            stream.flush();
            stream.getFD().sync();
        }
        return true;
    }

    private void saveActiveTask() throws Exception {
        writeAtomically(activeFile, activeTask.toString());
    }

    private List<JSONObject> readPendingTasks() throws Exception {
        List<JSONObject> result = new ArrayList<>();
        if (!pendingFile.isFile()) return result;
        try (BufferedReader reader = new BufferedReader(new FileReader(pendingFile))) {
            String line;
            while ((line = reader.readLine()) != null) {
                try { result.add(new JSONObject(line)); } catch (Exception ignored) { }
            }
        }
        return result;
    }

    private List<Example> examplesFrom(JSONObject task) throws Exception {
        List<Example> result = new ArrayList<>();
        String goal = task.optString("goal", "");
        boolean successful = "success".equals(task.optString("outcome"));
        JSONArray transitions = task.optJSONArray("transitions");
        if (transitions == null) return result;
        float[] taskMemory = new float[INPUT];
        for (int i = 0; i < transitions.length(); i++) {
            JSONObject transition = transitions.optJSONObject(i);
            if (transition == null) continue;
            JSONObject state = transition.optJSONObject("before");
            JSONObject action = transition.optJSONObject("action");
            if (state == null || action == null) continue;
            updateMemoryVector(taskMemory, goal, state);
            List<Candidate> candidates = makeCandidates(state);
            JSONObject correction = transition.optJSONObject("correction");
            JSONObject preferredAction = correction == null ? null : correction.optJSONObject("preferredAction");
            if (preferredAction != null) {
                int preferred = findTarget(candidates, preferredAction);
                int rejected = findTarget(candidates, correction.optJSONObject("rejectedAction"));
                if (rejected < 0) rejected = findTarget(candidates, action);
                if (preferred >= 0 && candidates.size() > 1 && preferred != rejected) {
                    result.add(new Example(goal, state, candidates, preferred, taskMemory.clone(), true));
                }
            } else if (successful && transition.optBoolean("actionAccepted", false)) {
                int target = findTarget(candidates, action);
                if (target >= 0 && candidates.size() > 1) {
                    result.add(new Example(goal, state, candidates, target, taskMemory.clone(), false));
                }
            }
            JSONObject after = transition.optJSONObject("after");
            if (after != null) updateMemoryVector(taskMemory, goal, after);
        }
        return result;
    }

    private void trainExample(Model target, Example example, float learningRate) {
        float[][] features = new float[example.candidates.size()][];
        Forward[] forwards = new Forward[example.candidates.size()];
        for (int i = 0; i < example.candidates.size(); i++) {
            features[i] = buildFeatures(example.goal, example.state, example.candidates.get(i), example.memory);
            forwards[i] = target.forward(features[i]);
        }
        int positiveIndex = example.targetIndex;
        Forward positive = forwards[positiveIndex];
        List<Integer> negatives = new ArrayList<>();
        for (int i = 0; i < forwards.length; i++) if (i != positiveIndex) negatives.add(i);
        Collections.sort(negatives, (a, b) -> Float.compare(forwards[b].score, forwards[a].score));
        int count = Math.min(3, negatives.size());
        for (int i = 0; i < count; i++) {
            int negativeIndex = negatives.get(i);
            float z = 1.0f - positive.score + forwards[negativeIndex].score;
            float grad = (float) (1.0 / (1.0 + Math.exp(-Math.max(-12, Math.min(12, z)))));
            target.applyGradient(positive, -grad, learningRate);
            target.applyGradient(forwards[negativeIndex], grad, learningRate);
        }
        target.applyRouterLoadBalance(forwards, learningRate);
    }

    private double evaluate(Model candidate, List<Example> examples) {
        if (examples.isEmpty()) return 0;
        double reciprocalRank = 0;
        for (Example example : examples) {
            float best = Float.NEGATIVE_INFINITY;
            float target = Float.NEGATIVE_INFINITY;
            int rank = 1;
            float[] scores = new float[example.candidates.size()];
            for (int i = 0; i < scores.length; i++) {
                scores[i] = candidate.forward(buildFeatures(example.goal, example.state, example.candidates.get(i), example.memory)).score;
                if (!Float.isFinite(scores[i])) return 0;
                if (scores[i] > best) best = scores[i];
            }
            target = scores[example.targetIndex];
            for (int i = 0; i < scores.length; i++) if (scores[i] > target) rank++;
            reciprocalRank += 1.0 / rank;
        }
        return reciprocalRank / examples.size();
    }

    private double evaluateLoss(Model candidate, List<Example> examples) {
        if (examples.isEmpty() || !candidate.hasFiniteWeights()) return Double.POSITIVE_INFINITY;
        double totalLoss = 0;
        int comparisons = 0;
        for (Example example : examples) {
            float targetScore = candidate.forward(buildFeatures(example.goal, example.state,
                    example.candidates.get(example.targetIndex), example.memory)).score;
            if (!Float.isFinite(targetScore)) return Double.POSITIVE_INFINITY;
            for (int i = 0; i < example.candidates.size(); i++) {
                if (i == example.targetIndex) continue;
                float negativeScore = candidate.forward(buildFeatures(example.goal, example.state,
                        example.candidates.get(i), example.memory)).score;
                if (!Float.isFinite(negativeScore)) return Double.POSITIVE_INFINITY;
                double margin = negativeScore - targetScore;
                totalLoss += Math.log1p(Math.exp(Math.max(-20, Math.min(20, margin))));
                comparisons++;
            }
        }
        return comparisons == 0 ? Double.POSITIVE_INFINITY : totalLoss / comparisons;
    }

    private static int findTarget(List<Candidate> candidates, JSONObject action) {
        String name = action.optString("action", "");
        JSONArray path = action.optJSONArray("path");
        for (int i = 0; i < candidates.size(); i++) {
            Candidate candidate = candidates.get(i);
            if (!candidate.action.equals(name)) continue;
            if (samePath(candidate.path, path)) return i;
        }
        return -1;
    }

    private static boolean samePath(JSONArray a, JSONArray b) {
        if (a == null || b == null || a.length() != b.length()) return a == null && b == null;
        for (int i = 0; i < a.length(); i++) if (a.optInt(i, -1) != b.optInt(i, -2)) return false;
        return true;
    }

    private List<Candidate> makeCandidates(JSONObject state) {
        List<Candidate> result = new ArrayList<>();
        JSONArray nodes = state == null ? null : state.optJSONArray("nodes");
        if (nodes != null) {
            for (int i = 0; i < nodes.length() && result.size() < MAX_CANDIDATES - 1 && i < MAX_NODES; i++) {
                JSONObject node = nodes.optJSONObject(i);
                if (node == null || isSensitiveNode(node)
                        || !node.optBoolean("enabled", true) || !node.optBoolean("visible", true)) continue;
                JSONArray path = node.optJSONArray("path");
                if (path == null) continue;
                String label = redact(node.optString("text", ""), 90);
                if (label.isEmpty()) label = redact(node.optString("contentDescription", ""), 90);
                if (label.isEmpty()) label = descendantLabel(nodes, path, i);
                if (node.optBoolean("clickable")) result.add(new Candidate("click", path, label));
                if (node.optBoolean("editable") && result.size() < MAX_CANDIDATES - 1)
                    result.add(new Candidate("set_text", path, label));
                if (node.optBoolean("focusable") && result.size() < MAX_CANDIDATES - 1)
                    result.add(new Candidate("focus", path, label));
                if (node.optBoolean("longClickable") && result.size() < MAX_CANDIDATES - 1) {
                    result.add(new Candidate("long_click", path, label));
                    if (result.size() < MAX_CANDIDATES - 1) result.add(new Candidate("hold", path, label));
                }
                // Train on the same overlap-preserving gesture the agent executes, not a blind page jump.
                if (node.optBoolean("scrollable") && result.size() < MAX_CANDIDATES - 1)
                    result.add(new Candidate("swipe", path, label + " overlap scroll"));
            }
        }
        result.add(new Candidate("back", null, "Android back"));
        return result;
    }

    private static float[] buildFeatures(String goal, JSONObject state, Candidate candidate, float[] memory) {
        float[] vector = new float[INPUT];
        addTokens(vector, "goal", redact(goal, 500), 0.85f);
        addTokens(vector, "app", state == null ? "" : state.optString("packageName", ""), 0.5f);
        JSONArray nodes = state == null ? null : state.optJSONArray("nodes");
        int count = nodes == null ? 0 : Math.min(nodes.length(), MAX_NODES);
        addFeature(vector, "node-count:" + Math.min(80, count / 4), 0.25f);
        for (int i = 0; i < count; i++) {
            JSONObject node = nodes.optJSONObject(i);
            if (node == null) continue;
            boolean secret = isSensitiveNode(node);
            if (secret) continue;
            String text = redact(node.optString("text", ""), 1024);
            String desc = redact(node.optString("contentDescription", ""), 1024);
            addTokens(vector, "text", text, 0.055f);
            addTokens(vector, "description", desc, 0.07f);
            addTokens(vector, "class", node.optString("className", ""), 0.12f);
            addTokens(vector, "id", node.optString("resourceId", ""), 0.09f);
            if (node.optBoolean("clickable")) addFeature(vector, "node:clickable", 0.08f);
            if (node.optBoolean("scrollable")) addFeature(vector, "node:scrollable", 0.08f);
            if (node.optBoolean("longClickable")) addFeature(vector, "node:longclick", 0.04f);
        }
        if (candidate != null) {
            addTokens(vector, "candidate-action", candidate.action, 0.9f);
            addTokens(vector, "candidate-label", candidate.label, 0.45f);
            if (candidate.path != null) {
                addFeature(vector, "path-depth:" + candidate.path.length(), 0.16f);
                for (int p = 0; p < candidate.path.length(); p++) addFeature(vector,
                        "path-index:" + p + ":" + candidate.path.optInt(p), 0.07f);
            }
        }
        if (memory != null) for (int i = 0; i < INPUT; i++) vector[i] += memory[i] * 0.12f;
        float norm = 0;
        for (float value : vector) norm += value * value;
        norm = (float) Math.sqrt(norm);
        if (norm > 0.0001f) for (int i = 0; i < INPUT; i++) vector[i] /= norm;
        return vector;
    }

    private void updateFastMemory(String goal, JSONObject state) {
        if (state == null) return;
        long now = System.currentTimeMillis();
        String packageName = state.optString("packageName", "");
        String currentTask = activeTask == null
                ? "inference:" + redact(goal, 120) + ":" + packageName
                : activeTask.optString("taskId", "inference");
        boolean expiredInferenceMemory = activeTask == null
                && (now - lastMemoryUpdateAt > 300000L || !packageName.equals(lastMemoryPackage));
        if (!currentTask.equals(memoryTaskId) || expiredInferenceMemory) {
            clearFastMemory();
            memoryTaskId = currentTask;
        }
        updateMemoryVector(fastMemory, goal, state);
        lastMemoryUpdateAt = now;
        lastMemoryPackage = packageName;
    }

    private static void updateMemoryVector(float[] memory, String goal, JSONObject state) {
        float[] input = buildFeatures(goal, state, null, null);
        for (int i = 0; i < INPUT; i++) {
            float surprise = Math.abs(input[i] - memory[i]);
            float gate = 0.035f + 0.12f * (float) (1.0 / (1.0 + Math.exp(-8.0 * (surprise - 0.12f))));
            memory[i] += gate * (input[i] - memory[i]);
        }
    }

    private void clearFastMemory() {
        Arrays.fill(fastMemory, 0f);
        memoryTaskId = activeTask == null ? "" : activeTask.optString("taskId", "");
        lastMemoryUpdateAt = 0;
        lastMemoryPackage = "";
    }

    private static JSONObject compactState(JSONObject state) throws Exception {
        if (state == null) return null;
        JSONObject safe = new JSONObject();
        safe.put("packageName", redact(state.optString("packageName", ""), 120));
        safe.put("source", redact(state.optString("source", "trident-accessibility"), 40));
        JSONArray nodes = state.optJSONArray("nodes");
        JSONArray compact = new JSONArray();
        if (nodes != null) {
            for (int i = 0; i < nodes.length() && i < MAX_NODES; i++) {
                JSONObject node = nodes.optJSONObject(i);
                if (node == null) continue;
                JSONObject item = new JSONObject();
                boolean sensitive = false;
                JSONArray path = node.optJSONArray("path");
                if (path != null) item.put("path", new JSONArray(path.toString()));
                item.put("packageName", redact(node.optString("packageName", state.optString("packageName", "")), 120));
                item.put("className", redact(node.optString("className", ""), 100));
                item.put("resourceId", redact(node.optString("resourceId", ""), 100));
                item.put("text", sensitive ? "" : redact(node.optString("text", ""), 1024));
                item.put("contentDescription", sensitive ? "" : redact(node.optString("contentDescription", ""), 1024));
                item.put("password", node.optBoolean("password"));
                item.put("editable", node.optBoolean("editable"));
                item.put("clickable", node.optBoolean("clickable"));
                item.put("longClickable", node.optBoolean("longClickable"));
                item.put("scrollable", node.optBoolean("scrollable"));
                item.put("focusable", node.optBoolean("focusable"));
                item.put("enabled", node.optBoolean("enabled", true));
                item.put("visible", node.optBoolean("visible", true));
                item.put("selected", node.optBoolean("selected"));
                JSONObject bounds = node.optJSONObject("bounds");
                if (bounds != null) item.put("bounds", new JSONObject(bounds.toString()));
                compact.put(item);
            }
        }
        safe.put("nodes", compact);
        return safe;
    }

    private static JSONObject compactAction(JSONObject action) throws Exception {
        JSONObject result = new JSONObject();
        if (action == null) return result.put("action", "unknown");
        String name = action.optString("action", "unknown");
        result.put("action", name);
        JSONArray path = action.optJSONArray("path");
        if (path != null) result.put("path", new JSONArray(path.toString()));
        for (String key : new String[]{"x", "y", "x1", "y1", "x2", "y2", "durationMs"}) {
            if (action.has(key)) result.put(key, action.opt(key));
        }
        if ("set_text".equals(name) && action.has("text")) result.put("text", redact(action.optString("text", ""), 10000));
        return result;
    }

    private static boolean isSensitiveState(JSONObject state) {
        if (state == null) return false;
        // The user has authorised local learning from all visible app screens, including credential managers.
        return false;
    }

    private static boolean isSensitiveNode(JSONObject node) {
        return false;
    }

    private static boolean isSensitivePackage(String packageName) {
        return false;
    }

    private static void addTokens(float[] vector, String namespace, String value, float weight) {
        if (value == null || value.isEmpty()) return;
        String lower = value.toLowerCase(Locale.ROOT);
        StringBuilder token = new StringBuilder();
        int tokenCount = 0;
        for (int i = 0; i <= lower.length(); i++) {
            char ch = i == lower.length() ? ' ' : lower.charAt(i);
            if (Character.isLetterOrDigit(ch) || ch == '_' || ch == '.') {
                token.append(ch);
            } else if (token.length() > 0) {
                addFeature(vector, namespace + ":" + token.toString(), weight);
                token.setLength(0);
                if (++tokenCount >= 32) break;
            }
        }
    }

    private static void addFeature(float[] vector, String feature, float weight) {
        int hash = feature.hashCode();
        hash ^= (hash >>> 16);
        hash *= 0x7feb352d;
        hash ^= (hash >>> 15);
        hash *= 0x846ca68b;
        hash ^= (hash >>> 16);
        int index = (hash & 0x7fffffff) % INPUT;
        float sign = (hash & 1) == 0 ? 1f : -1f;
        vector[index] += sign * weight;
    }

    private static String redact(String value, int limit) {
        if (value == null) return "";
        String safe = value.trim();
        return safe.length() > limit ? safe.substring(0, limit) : safe;
    }

    private static double[] softmax(float[] scores) {
        double max = Double.NEGATIVE_INFINITY;
        for (float score : scores) max = Math.max(max, score);
        double total = 0;
        double[] values = new double[scores.length];
        for (int i = 0; i < scores.length; i++) {
            values[i] = Math.exp(Math.max(-30, Math.min(30, scores[i] - max)));
            total += values[i];
        }
        if (total <= 0) return values;
        for (int i = 0; i < values.length; i++) values[i] /= total;
        return values;
    }

    private static int parameterCount() {
        return EXPERTS * (HIDDEN * INPUT + HIDDEN + HIDDEN + 1) + EXPERTS * INPUT + EXPERTS;
    }

    private void saveModel(Model target, File file, File backup) throws Exception {
        if (!target.hasFiniteWeights()) throw new IllegalStateException("Refusing to save non-finite PhoneMind weights");
        File temp = new File(file.getParentFile(), file.getName() + ".tmp");
        try {
            try (FileOutputStream fileOut = new FileOutputStream(temp);
                 DataOutputStream out = new DataOutputStream(fileOut)) {
                out.writeInt(MODEL_MAGIC);
                out.writeInt(MODEL_FORMAT);
                out.writeInt(target.version);
                out.writeInt(parameterCount());
                target.write(out);
                out.flush();
                fileOut.getFD().sync();
            }
            Model verifiedTemp = new Model();
            loadModel(temp, verifiedTemp);

            boolean currentValid = false;
            if (file.isFile()) {
                try {
                    Model verifiedCurrent = new Model();
                    loadModel(file, verifiedCurrent);
                    currentValid = true;
                } catch (Exception corruptCurrent) {
                    currentValid = false;
                }
            }
            if (currentValid) {
                if (backup.isFile() && !wipeAndDelete(backup)) {
                    throw new java.io.IOException("Cannot replace previous PhoneMind checkpoint");
                }
                copyFile(file, backup);
            } else if (file.exists() && !wipeAndDelete(file)) {
                throw new java.io.IOException("Cannot remove corrupt PhoneMind checkpoint");
            }

            Os.rename(temp.getAbsolutePath(), file.getAbsolutePath());
            try {
                Model verifiedPromoted = new Model();
                loadModel(file, verifiedPromoted);
            } catch (Exception invalidPromotion) {
                if (backup.isFile()) {
                    try { restoreBackupCheckpoint(); } catch (Exception rollbackError) {
                        invalidPromotion.addSuppressed(rollbackError);
                    }
                }
                throw invalidPromotion;
            }
        } finally {
            if (temp.exists()) temp.delete();
        }
    }

    private void restoreBackupCheckpoint() throws Exception {
        if (!previousModelFile.isFile()) return;
        File temp = new File(root, modelFile.getName() + ".restore.tmp");
        try {
            copyFile(previousModelFile, temp);
            Model verified = new Model();
            loadModel(temp, verified);
            Os.rename(temp.getAbsolutePath(), modelFile.getAbsolutePath());
        } finally {
            if (temp.exists()) wipeAndDelete(temp);
        }
    }

    private static void loadModel(File file, Model target) throws Exception {
        long expectedBytes = 16L + (long) parameterCount() * 4L;
        if (!file.isFile() || file.length() != expectedBytes) {
            throw new IllegalStateException("PhoneMind checkpoint size mismatch");
        }
        try (DataInputStream in = new DataInputStream(new FileInputStream(file))) {
            if (in.readInt() != MODEL_MAGIC || in.readInt() != MODEL_FORMAT) {
                throw new IllegalStateException("Bad PhoneMind checkpoint header");
            }
            target.version = in.readInt();
            if (target.version < 1) throw new IllegalStateException("Invalid PhoneMind checkpoint version");
            if (in.readInt() != parameterCount()) {
                throw new IllegalStateException("PhoneMind parameter count mismatch");
            }
            target.read(in);
            if (in.read() != -1) throw new IllegalStateException("Trailing data in PhoneMind checkpoint");
            if (!target.hasFiniteWeights()) {
                throw new IllegalStateException("Non-finite values in PhoneMind checkpoint");
            }
        }
    }

    private void cleanupOrphanTemporaryFiles() {
        for (String name : new String[]{
                "active-task.json.tmp", "metrics.json.tmp", "phonemind.pmw.tmp",
                "phonemind.pmw.restore.tmp", "pending-experiences.remaining.tmp"}) {
            File orphan = new File(root, name);
            if (orphan.isFile()) wipeAndDelete(orphan);
        }
    }

    private void loadMetadata() {
        if (!metadataFile.isFile()) return;
        try {
            JSONObject info = new JSONObject(readAll(metadataFile));
            modelVersion = info.optInt("modelVersion", 0);
            trainedExamples = info.optInt("trainedExamples", 0);
            trainedTasks = info.optInt("trainedTasks", 0);
            validationAccuracy = info.optDouble("validationMeanReciprocalRank",
                    info.optDouble("validationAccuracy", 0));
            lastTrainingAt = info.optLong("lastTrainingAt", 0);
            lastTrainingStatus = info.optString("lastTrainingStatus", lastTrainingStatus);
            autoTrainingEnabled = info.optBoolean("autoTrainingEnabled", true);
        } catch (Exception ignored) { }
    }

    private void saveMetadata() throws Exception {
        JSONObject info = new JSONObject()
                .put("modelVersion", modelVersion)
                .put("trainedExamples", trainedExamples)
                .put("trainedTasks", trainedTasks)
                .put("validationMeanReciprocalRank", validationAccuracy)
                .put("lastTrainingAt", lastTrainingAt)
                .put("lastTrainingStatus", lastTrainingStatus)
                .put("autoTrainingEnabled", autoTrainingEnabled);
        writeAtomically(metadataFile, info.toString());
    }

    private static void writeAtomically(File target, String content) throws Exception {
        File temp = new File(target.getParentFile(), target.getName() + ".tmp");
        try {
            try (FileOutputStream out = new FileOutputStream(temp)) {
                out.write(content.getBytes(StandardCharsets.UTF_8));
                out.flush();
                out.getFD().sync();
            }
            Os.rename(temp.getAbsolutePath(), target.getAbsolutePath());
        } finally {
            if (temp.exists()) wipeAndDelete(temp);
        }
    }

    private static String readAll(File file) throws Exception {
        StringBuilder result = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new FileReader(file))) {
            String line;
            while ((line = reader.readLine()) != null) result.append(line).append('\n');
        }
        return result.toString();
    }

    private static void copyFile(File source, File destination) throws Exception {
        try (FileInputStream in = new FileInputStream(source);
             FileOutputStream out = new FileOutputStream(destination)) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = in.read(buffer)) >= 0) out.write(buffer, 0, count);
            out.flush();
            out.getFD().sync();
        }
    }

    private static boolean wipeAndDelete(File file) {
        if (file == null || !file.exists()) return true;
        if (!file.isFile()) return false;
        try (RandomAccessFile random = new RandomAccessFile(file, "rw")) {
            long length = random.length();
            byte[] zeros = new byte[4096];
            random.seek(0);
            while (length > 0) {
                int count = (int) Math.min(zeros.length, length);
                random.write(zeros, 0, count);
                length -= count;
            }
            random.getFD().sync();
        } catch (Exception ignored) { }
        try { file.delete(); } catch (Exception ignored) { }
        return !file.exists();
    }

    private static final class Candidate {
        final String action;
        final JSONArray path;
        final String label;
        Candidate(String action, JSONArray path, String label) {
            this.action = action;
            this.path = path;
            this.label = label == null ? "" : label;
        }
        JSONObject toJson() throws Exception {
            JSONObject value = new JSONObject().put("action", action).put("label", label);
            if (path != null) value.put("path", new JSONArray(path.toString()));
            return value;
        }
    }

    private static final class Example {
        final String goal;
        final JSONObject state;
        final List<Candidate> candidates;
        final int targetIndex;
        final float[] memory;
        final boolean corrected;
        Example(String goal, JSONObject state, List<Candidate> candidates, int targetIndex, float[] memory) {
            this(goal, state, candidates, targetIndex, memory, false);
        }
        Example(String goal, JSONObject state, List<Candidate> candidates, int targetIndex, float[] memory, boolean corrected) {
            this.goal = goal;
            this.state = state;
            this.candidates = candidates;
            this.targetIndex = targetIndex;
            this.memory = memory;
            this.corrected = corrected;
        }
    }

    private static final class Forward {
        final float[] x;
        final int[] expert;
        final float[] gate;
        final float[][] hidden;
        final float[] expertScore;
        final float score;
        Forward(float[] x, int[] expert, float[] gate, float[][] hidden, float[] expertScore, float score) {
            this.x = x;
            this.expert = expert;
            this.gate = gate;
            this.hidden = hidden;
            this.expertScore = expertScore;
            this.score = score;
        }
    }

    private static final class Model {
        final float[][][] w1 = new float[EXPERTS][HIDDEN][INPUT];
        final float[][] b1 = new float[EXPERTS][HIDDEN];
        final float[][] w2 = new float[EXPERTS][HIDDEN];
        final float[] b2 = new float[EXPERTS];
        final float[][] router = new float[EXPERTS][INPUT];
        final float[] routerBias = new float[EXPERTS];
        final float[][][] v1 = new float[EXPERTS][HIDDEN][INPUT];
        final float[][] vb1 = new float[EXPERTS][HIDDEN];
        final float[][] v2 = new float[EXPERTS][HIDDEN];
        final float[] vb2 = new float[EXPERTS];
        final float[][] vr = new float[EXPERTS][INPUT];
        final float[] vrb = new float[EXPERTS];
        int version = 0;

        Model() {
            Random random = new Random(System.currentTimeMillis() ^ System.nanoTime());
            float scale1 = (float) Math.sqrt(6.0 / (INPUT + HIDDEN));
            float scale2 = (float) Math.sqrt(6.0 / (HIDDEN + 1));
            for (int e = 0; e < EXPERTS; e++) {
                for (int h = 0; h < HIDDEN; h++) {
                    for (int i = 0; i < INPUT; i++) w1[e][h][i] = (random.nextFloat() * 2 - 1) * scale1;
                    w2[e][h] = (random.nextFloat() * 2 - 1) * scale2;
                }
                for (int i = 0; i < INPUT; i++) router[e][i] = (random.nextFloat() * 2 - 1) * 0.015f;
            }
        }

        Model copy() {
            Model result = new Model();
            for (int e = 0; e < EXPERTS; e++) {
                result.version = version;
                System.arraycopy(b1[e], 0, result.b1[e], 0, HIDDEN);
                System.arraycopy(w2[e], 0, result.w2[e], 0, HIDDEN);
                System.arraycopy(router[e], 0, result.router[e], 0, INPUT);
                result.b2[e] = b2[e];
                result.routerBias[e] = routerBias[e];
                for (int h = 0; h < HIDDEN; h++) System.arraycopy(w1[e][h], 0, result.w1[e][h], 0, INPUT);
            }
            return result;
        }

        Forward forward(float[] input) {
            float[] logits = new float[EXPERTS];
            for (int e = 0; e < EXPERTS; e++) {
                float value = routerBias[e];
                for (int i = 0; i < INPUT; i++) value += router[e][i] * input[i];
                logits[e] = value;
            }
            double[] probs = softmax(logits);
            int first = 0, second = 1;
            if (probs[second] > probs[first]) { int tmp = first; first = second; second = tmp; }
            for (int e = 2; e < EXPERTS; e++) {
                if (probs[e] > probs[first]) { second = first; first = e; }
                else if (probs[e] > probs[second]) second = e;
            }
            float sum = (float) (probs[first] + probs[second]);
            float[] gates = new float[]{sum <= 0 ? 0.5f : (float) probs[first] / sum,
                    sum <= 0 ? 0.5f : (float) probs[second] / sum};
            int[] selected = new int[]{first, second};
            float[][] activations = new float[TOP_K][HIDDEN];
            float[] scores = new float[TOP_K];
            float combined = 0;
            for (int k = 0; k < TOP_K; k++) {
                int expert = selected[k];
                float value = b2[expert];
                for (int h = 0; h < HIDDEN; h++) {
                    float hiddenValue = b1[expert][h];
                    for (int i = 0; i < INPUT; i++) hiddenValue += w1[expert][h][i] * input[i];
                    float activation = (float) Math.tanh(hiddenValue);
                    activations[k][h] = activation;
                    value += w2[expert][h] * activation;
                }
                scores[k] = value;
                combined += gates[k] * value;
            }
            return new Forward(input, selected, gates, activations, scores, combined);
        }

        void applyRouterLoadBalance(Forward[] forwards, float learningRate) {
            if (forwards == null || forwards.length == 0) return;
            float[] selectedCounts = new float[EXPERTS];
            for (Forward forward : forwards) {
                for (int expert : forward.expert) selectedCounts[expert] += 1f;
            }
            float totalSelections = forwards.length * (float) TOP_K;
            for (int expert = 0; expert < EXPERTS; expert++) {
                float observedShare = selectedCounts[expert] / totalSelections;
                float targetShare = 1f / EXPERTS;
                routerBias[expert] -= learningRate * 0.2f * (observedShare - targetShare);
            }
        }

        void applyGradient(Forward f, float gradient, float lr) {
            float clipped = Math.max(-1f, Math.min(1f, gradient));
            float[] routerGradient = new float[TOP_K];
            for (int k = 0; k < TOP_K; k++) {
                int e = f.expert[k];
                float gate = f.gate[k];
                float dScore = clipped * gate;
                float[] dHidden = new float[HIDDEN];
                for (int h = 0; h < HIDDEN; h++) {
                    float activation = f.hidden[k][h];
                    dHidden[h] = dScore * w2[e][h] * (1f - activation * activation);
                    float gradW2 = dScore * activation;
                    v2[e][h] = 0.85f * v2[e][h] + gradW2;
                    w2[e][h] -= lr * v2[e][h];
                    vb1[e][h] = 0.85f * vb1[e][h] + dHidden[h];
                    b1[e][h] -= lr * vb1[e][h];
                    for (int i = 0; i < INPUT; i++) {
                        float gradW1 = dHidden[h] * f.x[i];
                        v1[e][h][i] = 0.85f * v1[e][h][i] + gradW1;
                        w1[e][h][i] -= lr * v1[e][h][i];
                    }
                }
                vb2[e] = 0.85f * vb2[e] + dScore;
                b2[e] -= lr * vb2[e];
                routerGradient[k] = gate * (f.expertScore[k] - f.score) * clipped;
            }
            for (int k = 0; k < TOP_K; k++) {
                int e = f.expert[k];
                float g = routerGradient[k];
                vrb[e] = 0.85f * vrb[e] + g;
                routerBias[e] -= lr * vrb[e];
                for (int i = 0; i < INPUT; i++) {
                    vr[e][i] = 0.85f * vr[e][i] + g * f.x[i];
                    router[e][i] -= lr * vr[e][i];
                }
            }
        }

        boolean hasFiniteWeights() {
            for (int e = 0; e < EXPERTS; e++) {
                for (int h = 0; h < HIDDEN; h++) {
                    if (!Float.isFinite(b1[e][h]) || !Float.isFinite(w2[e][h])) return false;
                    for (int i = 0; i < INPUT; i++) if (!Float.isFinite(w1[e][h][i])) return false;
                }
                if (!Float.isFinite(b2[e]) || !Float.isFinite(routerBias[e])) return false;
                for (int i = 0; i < INPUT; i++) if (!Float.isFinite(router[e][i])) return false;
            }
            return true;
        }

        void write(DataOutputStream out) throws Exception {
            for (int e = 0; e < EXPERTS; e++) {
                for (int h = 0; h < HIDDEN; h++) for (int i = 0; i < INPUT; i++) out.writeFloat(w1[e][h][i]);
                for (int h = 0; h < HIDDEN; h++) out.writeFloat(b1[e][h]);
                for (int h = 0; h < HIDDEN; h++) out.writeFloat(w2[e][h]);
                out.writeFloat(b2[e]);
            }
            for (int e = 0; e < EXPERTS; e++) {
                for (int i = 0; i < INPUT; i++) out.writeFloat(router[e][i]);
                out.writeFloat(routerBias[e]);
            }
        }

        void read(DataInputStream in) throws Exception {
            for (int e = 0; e < EXPERTS; e++) {
                for (int h = 0; h < HIDDEN; h++) for (int i = 0; i < INPUT; i++) w1[e][h][i] = in.readFloat();
                for (int h = 0; h < HIDDEN; h++) b1[e][h] = in.readFloat();
                for (int h = 0; h < HIDDEN; h++) w2[e][h] = in.readFloat();
                b2[e] = in.readFloat();
            }
            for (int e = 0; e < EXPERTS; e++) {
                for (int i = 0; i < INPUT; i++) router[e][i] = in.readFloat();
                routerBias[e] = in.readFloat();
            }
        }
    }
}
