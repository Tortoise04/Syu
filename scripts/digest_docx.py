"""Render a single group's pre-filtered audit rows, never read raw logs."""
import json
import sys
from docx import Document
from docx.shared import Cm, Pt, RGBColor
from docx.oxml import OxmlElement
from docx.oxml.ns import qn


def render(report, dest):
    doc = Document()
    section = doc.sections[0]
    section.page_width, section.page_height = Cm(21), Cm(29.7)
    section.left_margin = section.right_margin = Cm(1.4)
    section.top_margin = section.bottom_margin = Cm(1.6)
    style = doc.styles['Normal']
    style.font.name = 'Microsoft YaHei'
    style.element.rPr.rFonts.set(qn('w:eastAsia'), 'Microsoft YaHei')
    style.font.size = Pt(9)
    style.paragraph_format.space_after = Pt(3)
    doc.add_heading('群守卫判定明细', 0)
    doc.add_paragraph(f"{report['day']}   ·   群 {report['group']}   ·   记录 {report['counts']['records']} 条   ·   送审有结论 {report['counts']['sent']} 条")
    doc.add_paragraph(report['attention'] + '。同一消息保留后果最重的判定。')
    for alert in report['alerts']:
        doc.add_paragraph('注意：' + alert)
    widths = [1.8, 2.0, 1.4, 5.3, 2.7, 5.0]
    header = ['时间', '昵称', '后果', '内容', '条款', '理由']
    expected = []
    for level in (3, 2, 1):
        entries = [r['cells'] for r in report['rows'] if r['severity'] == level]
        doc.add_heading(f'{level} 档   /   {len(entries)} 条', 1)
        table = doc.add_table(rows=0, cols=len(widths))
        table.style = 'Table Grid'
        table.autofit = False
        for column, width in zip(table.columns, widths):
            column.width = Cm(width)
        lines = [header] + (entries or [['当日无', '', '', '', '', '']])
        expected.append(lines)
        for idx, values in enumerate(lines):
            row = table.add_row()
            props = row._tr.get_or_add_trPr()
            props.append(OxmlElement('w:cantSplit'))
            if not idx:
                props.append(OxmlElement('w:tblHeader'))
            for cell, value, width in zip(row.cells, values, widths):
                cell.width = Cm(width)
                shade = OxmlElement('w:shd')
                shade.set(qn('w:fill'), '20394B' if not idx else ('F0F5F7' if idx % 2 == 0 else 'FFFFFF'))
                cell._tc.get_or_add_tcPr().append(shade)
                run = cell.paragraphs[0].add_run(value)
                if not idx:
                    run.bold = True
                    run.font.color.rgb = RGBColor.from_string('FFFFFF')
    doc.save(dest)
    check = Document(dest)
    if [[[c.text for c in r.cells] for r in t.rows] for t in check.tables] != expected:
        raise ValueError('Word table round trip failed')


if __name__ == '__main__':
    render(json.load(sys.stdin), sys.argv[1])
