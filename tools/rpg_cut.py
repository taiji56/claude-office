"""黒い（ぼんやり光る）背景の絵から、人物やモンスターを切り抜く（OpenCV の GrabCut）。tools/slice_rpg.py から使う。"""
import cv2, numpy as np, sys
from PIL import Image
OUT=''
def cut_quad(q):
    h,w=q.shape[:2]
    hsv=cv2.cvtColor(q,cv2.COLOR_BGR2HSV); v=hsv[...,2].astype(int)
    # 明るく細かいところ = 人物。周りのぼんやりした光は、ぼかしとの差が小さい
    blur=cv2.GaussianBlur(q,(0,0),6).astype(int)
    detail=np.abs(q.astype(int)-blur).sum(2)
    seed=((detail>40)|(v>170)).astype(np.uint8)
    seed=cv2.morphologyEx(seed,cv2.MORPH_CLOSE,np.ones((9,9),np.uint8))
    n,lab,stats,_=cv2.connectedComponentsWithStats(seed)
    if n<2: return None
    k=1+int(np.argmax(stats[1:,cv2.CC_STAT_AREA]))
    x,y,ww,hh=stats[k,:4]
    mask=np.full((h,w),cv2.GC_BGD,np.uint8)
    pad=12
    x0,y0,x1,y1=max(0,x-pad),max(0,y-pad),min(w,x+ww+pad),min(h,y+hh+pad)
    mask[y0:y1,x0:x1]=cv2.GC_PR_BGD
    mask[(lab==k)&(v>40)]=cv2.GC_PR_FGD
    core=cv2.erode((lab==k).astype(np.uint8),np.ones((7,7),np.uint8))
    mask[(core>0)&(v>60)]=cv2.GC_FGD
    bgd=np.zeros((1,65),np.float64); fgd=np.zeros((1,65),np.float64)
    cv2.grabCut(q,mask,None,bgd,fgd,5,cv2.GC_INIT_WITH_MASK)
    fg=((mask==cv2.GC_FGD)|(mask==cv2.GC_PR_FGD)).astype(np.uint8)
    # いちばん大きなかたまりだけ残し、穴をうめる
    n,lab2,st2,_=cv2.connectedComponentsWithStats(fg)
    if n>1:
        k2=1+int(np.argmax(st2[1:,cv2.CC_STAT_AREA])); keep=(lab2==k2)
        # 近くの小さなかけら（剣先など）も残す
        for i in range(1,n):
            if i!=k2 and st2[i,cv2.CC_STAT_AREA]>60:
                cx,cy=st2[i,0]+st2[i,2]/2, st2[i,1]+st2[i,3]/2
                if x0<=cx<=x1 and y0<=cy<=y1: keep|=(lab2==i)
        fg=keep.astype(np.uint8)
    a=cv2.GaussianBlur(fg.astype(np.float32),(3,3),0)
    rgba=np.dstack([cv2.cvtColor(q,cv2.COLOR_BGR2RGB),(a*255).astype(np.uint8)])
    im=Image.fromarray(rgba,'RGBA'); return im.crop(im.getbbox())
def sheet(f, cols=2, rows=2):
    img=cv2.imread(f); H,W=img.shape[:2]; res=[]
    for r in range(rows):
        for c in range(cols):
            q=img[r*H//rows:(r+1)*H//rows, c*W//cols:(c+1)*W//cols].copy()
            res.append(cut_quad(q))
    return res
if __name__=='__main__':
    f=sys.argv[1]
    ims=sheet(f)
    bg=Image.new('RGBA',(1200,420),(60,140,90,255)); x=10
    for im in ims:
        if im is None: continue
        im=im.resize((int(im.width*400/im.height),400)) if im.height>400 else im
        bg.alpha_composite(im,(x,10)); x+=im.width+20
    bg.save(OUT+'test.png')
