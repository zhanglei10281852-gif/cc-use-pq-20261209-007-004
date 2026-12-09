/* x86-64 bench fixture. The alternate probe adds a fixed synthetic offset.
   Build variants keep the same gauge and change only where time goes:
   PROBE_WAIT_MS sleeps inside the call (waiting for tooling), PROBE_SPIN_MS
   burns thread CPU during the actual probe execution (compute aggravation). */
.intel_syntax noprefix
.text
.globl probe_response
.type probe_response, @function
probe_response:
    push rbx
    push r12
    sub rsp, 24                     /* timespec storage, keeps calls aligned */
    mov ebx, edi                    /* preserve the synthetic input */
#ifdef PROBE_WAIT_MS
    mov QWORD PTR [rsp], PROBE_WAIT_MS / 1000
    mov QWORD PTR [rsp + 8], (PROBE_WAIT_MS % 1000) * 1000000
    mov rdi, rsp
    xor esi, esi
    call nanosleep@PLT
#endif
#ifdef PROBE_SPIN_MS
    mov edi, 3                      /* CLOCK_THREAD_CPUTIME_ID */
    mov rsi, rsp
    call clock_gettime@PLT
    imul r12, QWORD PTR [rsp], 1000000000
    add r12, QWORD PTR [rsp + 8]    /* thread CPU start in ns */
.spin_again:
    mov edi, 3
    mov rsi, rsp
    call clock_gettime@PLT
    imul rax, QWORD PTR [rsp], 1000000000
    add rax, QWORD PTR [rsp + 8]
    sub rax, r12
    cmp rax, PROBE_SPIN_MS * 1000000
    jl .spin_again
#endif
    lea eax, [rbx + rbx * 2 + PROBE_BIAS]
    add rsp, 24
    pop r12
    pop rbx
    ret
.size probe_response, .-probe_response
.section .note.GNU-stack,"",@progbits
