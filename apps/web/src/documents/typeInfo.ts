/** Name and sign of each document type. Apart from the registry, so that a chatroom can show them without the document engine. */
import type { DocumentType, KnownDocumentType } from "@pika/documents";
import { FileText, Globe, type LucideIcon, Presentation, Radical, Sigma, Table2, Workflow } from "lucide-react";

export interface DocumentTypeInfo {
	type: KnownDocumentType;
	label: string;
	icon: LucideIcon;
	/** The heading of the left sidebar, for a mode that has one. */
	sidebarHeading?: string;
}

export const DOCUMENT_TYPE_INFO: readonly DocumentTypeInfo[] = [
	{ type: "text", label: "Text", icon: FileText, sidebarHeading: "Outline" },
	{ type: "slides", label: "Slides", icon: Presentation },
	{ type: "diagram", label: "Diagram", icon: Workflow },
	{ type: "typst", label: "Typst", icon: Sigma, sidebarHeading: "Files" },
	{ type: "latex", label: "LaTeX", icon: Radical, sidebarHeading: "Files" },
	{ type: "web", label: "Web page", icon: Globe, sidebarHeading: "Elements" },
	{ type: "table", label: "Table", icon: Table2, sidebarHeading: "Views" },
];

export const typeInfo = (type: DocumentType): DocumentTypeInfo | undefined => DOCUMENT_TYPE_INFO.find((item) => item.type === type);
