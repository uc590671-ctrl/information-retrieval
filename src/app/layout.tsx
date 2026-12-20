import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "文档检索与 RAG 问答",
  description:
    "本地单用户的中文 RAG 工作台：上传 PDF、DOCX、TXT、Markdown 文档，建立索引，基于可核对的引用进行检索与问答。",
  applicationName: "文档检索与 RAG 问答",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#081b26",
  colorScheme: "dark",
};

export default function RootLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
