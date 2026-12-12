import AVFoundation
import Foundation

let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let audioDir = root.appendingPathComponent("assets/audio")
let composition = AVMutableComposition()
guard let track = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
    fatalError("Cannot create audio track")
}

var cursor = CMTime.zero
var timeline = [[String: Any]]()

func addClip(_ file: String, _ kind: String, _ part: Int = 0, _ question: Int = 0) throws {
    let asset = AVURLAsset(url: audioDir.appendingPathComponent(file))
    guard let source = asset.tracks(withMediaType: .audio).first else {
        fatalError("Missing audio track: \(file)")
    }
    let duration = asset.duration
    let start = CMTimeGetSeconds(cursor)
    try track.insertTimeRange(CMTimeRange(start: .zero, duration: duration), of: source, at: cursor)
    cursor = CMTimeAdd(cursor, duration)
    timeline.append(["kind": kind, "part": part, "question": question, "start": start, "end": CMTimeGetSeconds(cursor)])
}

func addSilence(_ seconds: Int, _ kind: String, _ part: Int, _ question: Int = 0) {
    let duration = CMTime(seconds: Double(seconds), preferredTimescale: 44100)
    let start = CMTimeGetSeconds(cursor)
    track.insertEmptyTimeRange(CMTimeRange(start: cursor, duration: duration))
    cursor = CMTimeAdd(cursor, duration)
    timeline.append(["kind": kind, "part": part, "question": question, "start": start, "end": CMTimeGetSeconds(cursor)])
}

try addClip("intro.m4a", "intro")
try addClip("part1_intro.m4a", "part_intro", 1)
try addClip("q1.m4a", "question_audio", 1, 1)
addSilence(40, "answer", 1, 1)
try addClip("q2.m4a", "question_audio", 1, 2)
addSilence(40, "answer", 1, 2)
try addClip("part2_prep.m4a", "part_intro", 2)
addSilence(180, "prep", 2)
try addClip("part2_answer.m4a", "question_audio", 2, 3)
addSilence(120, "answer", 2, 3)
try addClip("part3_prep.m4a", "part_intro", 3)
addSilence(420, "prep", 3)
try addClip("q4_answer.m4a", "question_audio", 3, 4)
addSilence(120, "answer", 3, 4)
try addClip("q5_answer.m4a", "question_audio", 3, 5)
addSilence(120, "answer", 3, 5)
try addClip("outro.m4a", "outro")

let output = audioDir.appendingPathComponent("exam_full.m4a")
try? FileManager.default.removeItem(at: output)
guard let exporter = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetAppleM4A) else {
    fatalError("Cannot create audio exporter")
}
exporter.outputURL = output
exporter.outputFileType = .m4a
let finished = DispatchSemaphore(value: 0)
exporter.exportAsynchronously { finished.signal() }
finished.wait()
guard exporter.status == .completed else {
    fatalError("Audio export failed: \(String(describing: exporter.error))")
}

let data = try JSONSerialization.data(withJSONObject: timeline, options: [.prettyPrinted, .sortedKeys])
try data.write(to: audioDir.appendingPathComponent("exam_timeline.json"))
print("Created \(output.path), \(CMTimeGetSeconds(cursor)) seconds")
