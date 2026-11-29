import Foundation

let image = URL(fileURLWithPath: CommandLine.arguments[1])
let data = try image.bookmarkData(options: [.minimalBookmark, .withoutImplicitSecurityScope],
                                  includingResourceValuesForKeys: nil,
                                  relativeTo: image.deletingLastPathComponent())
FileHandle.standardOutput.write(data)
