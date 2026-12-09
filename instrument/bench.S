/* Cooperative x86-64 bench. Only the supplied probe entry is called.
   With the optional "timed" argument the bench also emits SPAN records that
   bracket the load, gauge, probe and unload phases of every step with
   CLOCK_MONOTONIC and CLOCK_THREAD_CPUTIME_ID readings, so reviewers can
   attribute elapsed time to the actually loaded probe of each step. */
.intel_syntax noprefix
.section .rodata
file_maps:      .asciz "/proc/self/maps"
read_mode:      .asciz "r"
map_record:     .asciz "MAP %s"
begin_record:   .asciz "BEGIN %s %d\n"
hit_record:     .asciz "HIT %s %lx\n"
end_record:     .asciz "END %s %d %d\n"
span_record:    .asciz "SPAN %s %s %lx %lx %lx %lx\n"
header_record:  .asciz "BENCH 1 %d\n"
done_record:    .asciz "DONE"
symbol_probe:   .asciz "probe_response"
reference_role: .asciz "reference"
probe_role:     .asciz "probe"
span_load:      .asciz "load"
span_reference: .asciz "reference"
span_probe:     .asciz "probe"
span_unload:    .asciz "unload"
mode_mixed:     .asciz "mixed"
mode_cut:       .asciz "interrupted"
mode_reference: .asciz "reference"
mode_timed:     .asciz "timed"
warmup_name:    .asciz "warmup"
reload_name:    .asciz "reload"
return_name:    .asciz "return"
load_error:     .asciz "could not load the bench probe\n"
symbol_error:   .asciz "fixture probe entry missing\n"
cut_error:      .asciz "bench transport stopped before sealing the step\n"

.text
.globl bench_reference
.type bench_reference, @function
bench_reference:
    lea eax, [rdi + rdi * 2]
    ret
.size bench_reference, .-bench_reference

/* read_clock: edi = clock id, returns rax = clock reading in nanoseconds. */
.type read_clock, @function
read_clock:
    sub rsp, 24
    mov rsi, rsp
    call clock_gettime@PLT
    imul rax, QWORD PTR [rsp], 1000000000
    add rax, QWORD PTR [rsp + 8]
    add rsp, 24
    ret
.size read_clock, .-read_clock

/* emit_span(step=rdi, label=rsi, wall0=rdx, cpu0=rcx, wall1=r8, cpu1=r9). */
.type emit_span, @function
emit_span:
    push rbp
    mov rbp, rsp
    sub rsp, 16
    mov [rsp], r9                  /* cpu1 travels on the stack */
    mov rax, rcx
    mov rcx, rdx                   /* wall0 */
    mov r9, rax                    /* cpu0 */
    mov rdx, rsi                   /* label */
    mov rsi, rdi                   /* step name */
    lea rdi, span_record[rip]
    xor eax, eax
    call printf@PLT
    leave
    ret
.size emit_span, .-emit_span

/* Emit full rows from /proc/self/maps. A read error leaves the step unsealed. */
.type print_maps, @function
print_maps:
    push rbp
    mov rbp, rsp
    sub rsp, 48
    mov QWORD PTR [rbp - 16], 0     /* getline storage */
    mov QWORD PTR [rbp - 24], 0     /* getline capacity */
    lea rdi, file_maps[rip]
    lea rsi, read_mode[rip]
    call fopen@PLT
    test rax, rax
    je .maps_failed
    mov [rbp - 8], rax
.maps_next:
    lea rdi, [rbp - 16]
    lea rsi, [rbp - 24]
    mov rdx, [rbp - 8]
    call getline@PLT
    test rax, rax
    js .maps_finished
    mov rsi, [rbp - 16]
    lea rdi, map_record[rip]
    xor eax, eax
    call printf@PLT
    jmp .maps_next
.maps_finished:
    mov rdi, [rbp - 8]
    call ferror@PLT
    mov [rbp - 32], eax
    mov rdi, [rbp - 16]
    call free@PLT
    mov rdi, [rbp - 8]
    call fclose@PLT
    or eax, [rbp - 32]
    sete al
    movzx eax, al
    leave
    ret
.maps_failed:
    xor eax, eax
    leave
    ret
.size print_maps, .-print_maps

/* step(name, input, probe_path, interrupt, timed) returns true only after closure. */
.type step, @function
step:
    push rbp
    mov rbp, rsp
    sub rsp, 96
    mov [rbp - 8], rdi              /* step name */
    mov [rbp - 12], esi             /* synthetic input */
    mov [rbp - 16], ecx             /* interrupt flag */
    mov [rbp - 44], r8d             /* timing flag */
    mov [rbp - 88], rdx             /* probe path */
    mov edi, 1                      /* CLOCK_MONOTONIC */
    call read_clock
    mov [rbp - 56], rax             /* load wall start */
    mov edi, 3                      /* CLOCK_THREAD_CPUTIME_ID */
    call read_clock
    mov [rbp - 64], rax             /* load cpu start */
    mov rdi, [rbp - 88]
    mov esi, 2                     /* RTLD_NOW | RTLD_LOCAL */
    call dlopen@PLT
    test rax, rax
    je .step_no_library
    mov [rbp - 24], rax
    mov rdi, rax
    lea rsi, symbol_probe[rip]
    call dlsym@PLT
    test rax, rax
    je .step_no_symbol
    mov [rbp - 32], rax
    mov edi, 3
    call read_clock
    mov [rbp - 72], rax             /* load cpu end */
    mov edi, 1
    call read_clock
    mov [rbp - 80], rax             /* load wall end */
    cmp DWORD PTR [rbp - 44], 0
    je .load_span_done
    mov rdi, [rbp - 8]
    lea rsi, span_load[rip]
    mov rdx, [rbp - 56]
    mov rcx, [rbp - 64]
    mov r8, [rbp - 80]
    mov r9, [rbp - 72]
    call emit_span
.load_span_done:

    lea rdi, begin_record[rip]
    mov rsi, [rbp - 8]
    mov edx, [rbp - 12]
    xor eax, eax
    call printf@PLT
    call print_maps
    test eax, eax
    je .step_abort

    mov edi, 1
    call read_clock
    mov [rbp - 56], rax             /* gauge wall start */
    mov edi, 3
    call read_clock
    mov [rbp - 64], rax             /* gauge cpu start */
    mov edi, [rbp - 12]
    call bench_reference
    mov [rbp - 36], eax
    mov edi, 3
    call read_clock
    mov [rbp - 72], rax             /* gauge cpu end */
    mov edi, 1
    call read_clock
    mov [rbp - 80], rax             /* gauge wall end */
    cmp DWORD PTR [rbp - 44], 0
    je .gauge_span_done
    mov rdi, [rbp - 8]
    lea rsi, span_reference[rip]
    mov rdx, [rbp - 56]
    mov rcx, [rbp - 64]
    mov r8, [rbp - 80]
    mov r9, [rbp - 72]
    call emit_span
.gauge_span_done:
    lea rdi, hit_record[rip]
    lea rsi, reference_role[rip]
    lea rdx, bench_reference[rip]
    xor eax, eax
    call printf@PLT

    mov edi, 1
    call read_clock
    mov [rbp - 56], rax             /* probe wall start */
    mov edi, 3
    call read_clock
    mov [rbp - 64], rax             /* probe cpu start */
    mov edi, [rbp - 12]
    call QWORD PTR [rbp - 32]
    mov [rbp - 40], eax
    mov edi, 3
    call read_clock
    mov [rbp - 72], rax             /* probe cpu end */
    mov edi, 1
    call read_clock
    mov [rbp - 80], rax             /* probe wall end */
    cmp DWORD PTR [rbp - 44], 0
    je .probe_span_done
    mov rdi, [rbp - 8]
    lea rsi, span_probe[rip]
    mov rdx, [rbp - 56]
    mov rcx, [rbp - 64]
    mov r8, [rbp - 80]
    mov r9, [rbp - 72]
    call emit_span
.probe_span_done:
    lea rdi, hit_record[rip]
    lea rsi, probe_role[rip]
    mov rdx, [rbp - 32]
    xor eax, eax
    call printf@PLT
    cmp DWORD PTR [rbp - 16], 0
    jne .step_cut

    lea rdi, end_record[rip]
    mov rsi, [rbp - 8]
    mov edx, [rbp - 36]
    mov ecx, [rbp - 40]
    xor eax, eax
    call printf@PLT
    mov edi, 1
    call read_clock
    mov [rbp - 56], rax             /* unload wall start */
    mov edi, 3
    call read_clock
    mov [rbp - 64], rax             /* unload cpu start */
    mov rdi, [rbp - 24]
    call dlclose@PLT
    mov [rbp - 88], eax             /* dlclose result */
    mov edi, 3
    call read_clock
    mov [rbp - 72], rax             /* unload cpu end */
    mov edi, 1
    call read_clock
    mov [rbp - 80], rax             /* unload wall end */
    cmp DWORD PTR [rbp - 44], 0
    je .unload_span_done
    mov rdi, [rbp - 8]
    lea rsi, span_unload[rip]
    mov rdx, [rbp - 56]
    mov rcx, [rbp - 64]
    mov r8, [rbp - 80]
    mov r9, [rbp - 72]
    call emit_span
.unload_span_done:
    mov eax, [rbp - 88]
    test eax, eax
    sete al
    movzx eax, al
    leave
    ret
.step_no_library:
    lea rdi, load_error[rip]
    mov rsi, QWORD PTR stderr[rip]
    call fputs@PLT
    jmp .step_failed
.step_no_symbol:
    lea rdi, symbol_error[rip]
    jmp .step_diagnostic
.step_cut:
    lea rdi, cut_error[rip]
.step_diagnostic:
    mov rsi, QWORD PTR stderr[rip]
    call fputs@PLT
.step_abort:
    mov edi, 1
    call read_clock
    mov [rbp - 56], rax             /* aborted unload wall start */
    mov edi, 3
    call read_clock
    mov [rbp - 64], rax             /* aborted unload cpu start */
    mov rdi, [rbp - 24]
    call dlclose@PLT
    mov edi, 3
    call read_clock
    mov [rbp - 72], rax             /* aborted unload cpu end */
    mov edi, 1
    call read_clock
    mov [rbp - 80], rax             /* aborted unload wall end */
    cmp DWORD PTR [rbp - 44], 0
    je .step_failed
    mov rdi, [rbp - 8]
    lea rsi, span_unload[rip]
    mov rdx, [rbp - 56]
    mov rcx, [rbp - 64]
    mov r8, [rbp - 80]
    mov r9, [rbp - 72]
    call emit_span
.step_failed:
    xor eax, eax
    leave
    ret
.size step, .-step

.globl main
.type main, @function
main:
    push rbp
    mov rbp, rsp
    sub rsp, 48
    mov [rbp - 40], rsi             /* argv */
    mov DWORD PTR [rbp - 44], 0     /* timing flag */
    cmp edi, 4
    je .main_have_args
    cmp edi, 5
    jne .main_usage
    mov rax, [rsi + 32]
    mov rdi, rax
    lea rsi, mode_timed[rip]
    call strcmp@PLT
    test eax, eax
    jne .main_usage
    mov DWORD PTR [rbp - 44], 1
.main_have_args:
    mov rsi, [rbp - 40]
    mov rax, [rsi + 8]
    mov [rbp - 8], rax             /* requested profile */
    mov rax, [rsi + 16]
    mov [rbp - 16], rax            /* original probe */
    mov [rbp - 24], rax            /* probe at reload */
    mov rax, [rsi + 24]
    mov [rbp - 32], rax            /* replacement probe */
    mov DWORD PTR [rbp - 36], 0     /* interrupt at reload */
    mov rdi, [rbp - 8]
    lea rsi, mode_mixed[rip]
    call strcmp@PLT
    test eax, eax
    jne .try_interrupted
    mov rax, [rbp - 32]
    mov [rbp - 24], rax
    jmp .main_run
.try_interrupted:
    mov rdi, [rbp - 8]
    lea rsi, mode_cut[rip]
    call strcmp@PLT
    test eax, eax
    jne .try_reference
    mov DWORD PTR [rbp - 36], 1
    jmp .main_run
.try_reference:
    mov rdi, [rbp - 8]
    lea rsi, mode_reference[rip]
    call strcmp@PLT
    test eax, eax
    jne .main_usage
.main_run:
    mov rdi, QWORD PTR stdout[rip]
    xor esi, esi
    mov edx, 1                     /* _IOLBF */
    xor ecx, ecx
    call setvbuf@PLT
    call getpid@PLT
    lea rdi, header_record[rip]
    mov esi, eax
    xor eax, eax
    call printf@PLT

    lea rdi, warmup_name[rip]
    mov esi, 12
    mov rdx, [rbp - 16]
    xor ecx, ecx
    mov r8d, [rbp - 44]
    call step
    test eax, eax
    je .main_interrupted
    lea rdi, reload_name[rip]
    mov esi, -7
    mov rdx, [rbp - 24]
    mov ecx, [rbp - 36]
    mov r8d, [rbp - 44]
    call step
    test eax, eax
    je .main_interrupted
    lea rdi, return_name[rip]
    mov esi, 24
    mov rdx, [rbp - 16]
    xor ecx, ecx
    mov r8d, [rbp - 44]
    call step
    test eax, eax
    je .main_interrupted
    lea rdi, done_record[rip]
    call puts@PLT
    xor eax, eax
    leave
    ret
.main_interrupted:
    mov eax, 70
    leave
    ret
.main_usage:
    mov eax, 64
    leave
    ret
.size main, .-main
.section .note.GNU-stack,"",@progbits
