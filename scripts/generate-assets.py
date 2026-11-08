"""Regenerate the original demo poster, icon and silent video (Pillow + ffmpeg)."""
from pathlib import Path
import subprocess
from PIL import Image, ImageDraw, ImageFont

root = Path(__file__).resolve().parents[1]
output = root / 'public'
poster = Image.new('RGB', (1280, 720))
pixels = poster.load()
for y in range(720):
    for x in range(1280):
        t, u = x / 1280, y / 720
        pixels[x, y] = (int(207 + 24*t - 20*u), int(191 + 8*t - 20*u), int(220 - 8*t - 13*u))
draw = ImageDraw.Draw(poster)
draw.ellipse((715, -190, 1420, 515), fill=(215, 201, 222), outline=(228, 215, 230), width=2)
draw.ellipse((790, -110, 1340, 440), outline=(188, 169, 203), width=1)
draw.ellipse((870, -30, 1260, 360), outline=(188, 169, 203), width=1)
draw.ellipse((950, 50, 1180, 280), fill=(223, 209, 221))
draw.polygon([(0,630), (1280,410), (1280,720), (0,720)], fill=(175,157,191))
draw.polygon([(500,720), (1280,510), (1280,720)], fill=(156,139,174))
font = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
bold = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
draw.text((65,230), 'Make room', font=ImageFont.truetype(bold,80), fill=(71,56,89))
draw.text((65,325), 'for attention.', font=ImageFont.truetype(bold,80), fill=(71,56,89))
draw.text((70,460), 'A little less noise. A little more understanding.', font=ImageFont.truetype(font,21), fill=(104,85,122))
draw.text((70,601), 'CAPTIONLENS STUDIO     /     01', font=ImageFont.truetype(font,14), fill=(103,85,119))
poster.save(output / 'demo-poster.png')
icon = Image.new('RGBA', (128,128))
draw = ImageDraw.Draw(icon)
draw.rounded_rectangle((0,0,127,127), radius=27, fill=(118,96,143))
for points in [[(48,27),(27,27),(27,48)], [(80,27),(101,27),(101,48)], [(27,80),(27,101),(48,101)], [(80,101),(101,101),(101,80)]]:
    draw.line(points, fill='white', width=7, joint='curve')
draw.rounded_rectangle((43,48,85,55), radius=3, fill='white')
draw.rounded_rectangle((43,72,73,79), radius=3, fill=(217,198,237))
icon.save(output / 'icon128.png')
subprocess.run(['ffmpeg','-hide_banner','-loglevel','error','-loop','1','-i',str(output/'demo-poster.png'),'-t','84','-r','12','-c:v','libx264','-preset','fast','-crf','28','-pix_fmt','yuv420p','-movflags','+faststart','-y',str(output/'demo.mp4')],check=True)
