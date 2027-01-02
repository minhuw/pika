import SwiftUI
import UIKit

enum VisibleTextStyle: Equatable {
    case title2Bold
    case headline
    case subheadline
    case subheadlineMonospace
    case footnoteMonospace

    var isMonospace: Bool {
        switch self {
        case .subheadlineMonospace, .footnoteMonospace: return true
        default: return false
        }
    }

    func uiFont(compatibleWith traits: UITraitCollection) -> UIFont {
        switch self {
        case .title2Bold:
            let base = UIFont.preferredFont(forTextStyle: .title2, compatibleWith: traits)
            if let bold = base.fontDescriptor.withSymbolicTraits(.traitBold) {
                return UIFont(descriptor: bold, size: base.pointSize)
            }
            return base
        case .headline:
            return UIFont.preferredFont(forTextStyle: .headline, compatibleWith: traits)
        case .subheadline:
            return UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: traits)
        case .subheadlineMonospace:
            let base = UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: traits)
            if let mono = base.fontDescriptor.withDesign(.monospaced) {
                return UIFont(descriptor: mono, size: base.pointSize)
            }
            return UIFont.monospacedSystemFont(ofSize: base.pointSize, weight: .regular)
        case .footnoteMonospace:
            let base = UIFont.preferredFont(forTextStyle: .footnote, compatibleWith: traits)
            if let mono = base.fontDescriptor.withDesign(.monospaced) {
                return UIFont(descriptor: mono, size: base.pointSize)
            }
            return UIFont.monospacedSystemFont(ofSize: base.pointSize, weight: .regular)
        }
    }

    static func escapeUIFont(compatibleWith traits: UITraitCollection) -> UIFont {
        let base = UIFont.preferredFont(forTextStyle: .footnote, compatibleWith: traits)
        if let mono = base.fontDescriptor.withDesign(.monospaced) {
            let descriptor = mono.addingAttributes([
                .traits: [UIFontDescriptor.TraitKey.weight: UIFont.Weight.semibold],
            ])
            return UIFont(descriptor: descriptor, size: base.pointSize)
        }
        return UIFont.monospacedSystemFont(ofSize: base.pointSize, weight: .semibold)
    }
}

/// Renders call text with zero hyphenation anywhere (normal size and Accessibility Dynamic Type),
/// character wrapping for unbroken technical values (URLs, hashes, tool/server names), and every
/// control, bidi and zero-width scalar (except `\n`, `\t`, and valid emoji sequences) highlighted
/// inline as `⟨U+XXXX⟩` so what is shown is exactly what runs.
struct VisibleTextView: View {
    let text: String
    let style: VisibleTextStyle
    let color: Color
    let wrapByCharacter: Bool

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(
        _ text: String,
        style: VisibleTextStyle = .subheadline,
        color: Color = PikaTheme.current.ink,
        wrapByCharacter: Bool? = nil
    ) {
        self.text = text
        self.style = style
        self.color = color
        self.wrapByCharacter = wrapByCharacter ?? !text.contains(where: \.isWhitespace)
    }

    var body: some View {
        VisibleTextRepresentable(
            text: text,
            style: style,
            color: color,
            wrapByCharacter: wrapByCharacter,
            colorScheme: colorScheme,
            dynamicTypeSize: dynamicTypeSize
        )
    }
}

private struct VisibleTextRepresentable: UIViewRepresentable {
    let text: String
    let style: VisibleTextStyle
    let color: Color
    let wrapByCharacter: Bool
    let colorScheme: ColorScheme
    let dynamicTypeSize: DynamicTypeSize

    struct RenderKey: Equatable {
        let text: String
        let style: VisibleTextStyle
        let wrapByCharacter: Bool
        let colorScheme: ColorScheme
        let dynamicTypeSize: DynamicTypeSize
    }

    final class Coordinator {
        var lastKey: RenderKey?
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isScrollEnabled = false
        view.isSelectable = true
        view.dataDetectorTypes = []
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.textContainer.widthTracksTextView = true
        view.adjustsFontForContentSizeCategory = true
        view.accessibilityTraits = [.staticText]
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentCompressionResistancePriority(.required, for: .vertical)
        view.setContentHuggingPriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.required, for: .vertical)
        return view
    }

    func updateUIView(_ uiView: UITextView, context: Context) {
        let key = RenderKey(
            text: text,
            style: style,
            wrapByCharacter: wrapByCharacter,
            colorScheme: colorScheme,
            dynamicTypeSize: dynamicTypeSize
        )
        guard context.coordinator.lastKey != key else { return }
        context.coordinator.lastKey = key

        let lineBreakMode: NSLineBreakMode = wrapByCharacter ? .byCharWrapping : .byWordWrapping
        uiView.textContainer.lineBreakMode = lineBreakMode
        uiView.attributedText = buildAttributedText(
            traits: uiView.traitCollection,
            lineBreakMode: lineBreakMode
        )
        uiView.invalidateIntrinsicContentSize()
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: UITextView,
        context: Context
    ) -> CGSize? {
        if let proposedWidth = proposal.width {
            if proposedWidth <= 0 {
                return CGSize(width: 0, height: 0)
            }
            if proposedWidth.isFinite {
                let fitting = uiView.sizeThatFits(
                    CGSize(width: proposedWidth, height: .greatestFiniteMagnitude)
                )
                return CGSize(
                    width: min(proposedWidth, ceil(fitting.width)),
                    height: ceil(fitting.height)
                )
            }
        }
        let fitting = uiView.sizeThatFits(
            CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        )
        return CGSize(width: ceil(fitting.width), height: ceil(fitting.height))
    }

    private func buildAttributedText(
        traits: UITraitCollection,
        lineBreakMode: NSLineBreakMode
    ) -> NSAttributedString {
        let theme = PikaTheme.current
        let resolvedTraits = traits.modifyingTraits { mutable in
            mutable.userInterfaceStyle = colorScheme == .dark ? .dark : .light
        }
        let baseFont = style.uiFont(compatibleWith: resolvedTraits)
        let baseColor = UIColor(color).resolvedColor(with: resolvedTraits)

        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .natural
        paragraph.lineBreakMode = lineBreakMode
        paragraph.hyphenationFactor = 0.0
        paragraph.lineBreakStrategy = []
        paragraph.allowsDefaultTighteningForTruncation = false

        let baseAttributes: [NSAttributedString.Key: Any] = [
            .font: baseFont,
            .foregroundColor: baseColor,
            .paragraphStyle: paragraph,
        ]

        guard VisibleText.containsHiddenCharacters(text) else {
            return NSAttributedString(string: text, attributes: baseAttributes)
        }

        let escapeFont = VisibleTextStyle.escapeUIFont(compatibleWith: resolvedTraits)
        let escapeTextColor = UIColor(theme.amberText).resolvedColor(with: resolvedTraits)
        let escapeBackground = UIColor(theme.amberSoft).resolvedColor(with: resolvedTraits)
        let escapeAttributes: [NSAttributedString.Key: Any] = [
            .font: escapeFont,
            .foregroundColor: escapeTextColor,
            .backgroundColor: escapeBackground,
            .paragraphStyle: paragraph,
        ]

        let result = NSMutableAttributedString()
        for segment in VisibleText.segments(text) {
            switch segment {
            case .plain(let run):
                result.append(NSAttributedString(string: run, attributes: baseAttributes))
            case .escaped(let token):
                result.append(NSAttributedString(string: token, attributes: escapeAttributes))
            }
        }
        return result
    }
}

/// Displays a review field's complete value, or a preview with an explicit `Show all` control for
/// very long values (up to 256 KiB) chunked lazily so scrolling stays smooth.
struct ExpandableVisibleTextView: View {
    let field: ReviewField
    let style: VisibleTextStyle
    @State private var expanded: Bool
    private let theme = PikaTheme.current

    init(field: ReviewField, style: VisibleTextStyle? = nil, initiallyExpanded: Bool = false) {
        self.field = field
        self.style = style ?? (field.isMonospace ? .subheadlineMonospace : .subheadline)
        self._expanded = State(initialValue: initiallyExpanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !field.isLong {
                VisibleTextView(field.value, style: style, color: theme.ink)
            } else if !expanded {
                VisibleTextView(field.preview + "…", style: style, color: theme.ink)
                Button {
                    expanded = true
                } label: {
                    Text("Show all (\(TimeText.byteCount(field.value.utf8.count)))")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(theme.blue)
                        .frame(minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Show all of \(VisibleText.reveal(field.name))"))
            } else {
                let chunks = VisibleText.chunks(field.value)
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(chunks.enumerated()), id: \.offset) { _, chunk in
                        VisibleTextView(chunk, style: style, color: theme.ink)
                    }
                }
                Button {
                    expanded = false
                } label: {
                    Text("Show less")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(theme.blue)
                        .frame(minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Show less of \(VisibleText.reveal(field.name))"))
            }
        }
    }
}
